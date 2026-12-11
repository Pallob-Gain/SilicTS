<!-- SilicTS planning document. Project license not selected. -->

> Provenance: copied on 2026-12-11 from the session scratchpad file `hotspots/strings.md`, which is temporary. The content is unchanged except that scratch paths were rewritten to the copies in `docs/plans/design/`, or marked "evidence not preserved".

# Hotspots: strings, Map.get, JSON.parse, Buffer reads (ES3C28P, phase-1 AOT, out/p1/benchmark)

Scope: string-equals, string-switch-6, string-concat, map-get, json-parse, buffer-index-read, buffer-readInt16LE.
Sources (read-only): `out/p1/benchmark/application.ll`, `out/p1/benchmark.uvm.map.json`, `firmware.elf` (nm/objdump),
`out/p1/benchmark/project/sdkconfig`, and HEAD copies of `runtime/src/{aot,execution,lib,values,gc}.rs` (`git show HEAD:`; the working tree is mid phase-2).
Nothing in the checkout was edited or built.
Labels: **measured** = board medians you supplied, **counted** = read from IR or disassembly, **est.** = my estimate.

## 0. Summary

| case | measured µs | AOT mode | helper calls per op (counted) | malloc/free pairs per op (counted) | modelled µs (est.) | unexplained |
|---|---|---|---|---|---|---|
| string-equals | 46.2 | **strict** (fn 23) | 17 ticks + 16 helpers | 2 | 46.3 (fit) | ~0 |
| string-switch-6 | 120.1 | **strict** (fn 24) | 34 ticks + 31 helpers | 7 | 123 (prediction) | -3 % |
| string-concat | 82.1 | **strict** (fn 25) | 17 ticks + 16 helpers | ~5 + 1 realloc | 82.4 (fit) | ~0 |
| map-get | 49.0 | fast (fn 26) | 12 ticks, 8 moves, 2 value_op, cond, add, 1 ckpt, 1 flush | 2 | ~41 | ~16 % |
| buffer-index-read | 16.1 | fast (fn 27) | 3 ticks, 3 ckpts, ~5 flushes, 2 moves, buffer_op 7 | 0 | ~11-13.5 | ~20-30 % |
| buffer-readInt16LE | 23.8 | fast (fn 28) | 6 ticks, 3 ckpts, 7 flushes, 4 moves, buffer_op 26, add | 0 | ~17-20 | ~17-28 % |
| json-parse | 701 | fast (fn 30) | 4 ticks, 1 ckpt, 2 flushes, 3 moves, value_op 129 | ~13 | ~180-250 | **~65 %** |

Main findings:
1. **The three string cases run their whole loop in the strict path.** In `_fast`, `holder.word`, `holder.left` and `holder.right` go through `uvm_aot_try_property_scalar(..., 11)`, which declines (returns 4) because the value is a string. The code then calls generic `uvm_aot_fn_3` (`__get_property`); `try_get_number` fails on reload because the ADD/EQ guard rule forced Number onto those operands; and `uvm_aot_enter_strict(6)` switches to `uvm_aot_fn_N_strict` for the rest of the call. Every bytecode instruction then pays `uvm_aot_tick` plus one boxed helper. This is design stage S0.2 (phase 2 is fixing it).
2. **A string CONST or MOVE costs about 10 µs.** `Value::String(String)` is an owned heap string. Each `const` or `move` of a string runs `malloc` + memcpy, and the next overwrite of that register runs `free`. Fitting the three strict cases gives **about 10.3 µs per string clone+free** and **about 1.5 µs per strict instruction** (tick + numeric helper). That matches the earlier note of 5-12 µs per malloc+free. It accounts for 45 %, 60 % and about 70 % of string-equals, string-switch and string-concat, 42 % of map-get, and about 20 % of json-parse.
3. **json-parse** makes about 13 malloc/free pairs. Each parse also runs a **full `storage_bytes()` heap scan** (`with_storage_scope`) and a `non_value_storage_bytes()` scan, and the cycle collector (SipHash `HashMap`) runs every 64 parses. That covers only about 1/3 of the 701 µs. The leading hypothesis for the remaining ~450 µs is flash I-cache misses: 16 KB ICache, a 14.3 KB `Registry::dispatch`, and a large per-parse code footprint. This is **not proven**; section 5.3 lists experiments to test it.
4. The buffer cases have no allocations. Their cost is fixed overhead: ticks, checkpoints, flushes of registers the helper never reads, Rc moves of the view, a 32-slot slice initialisation, and soft-float index checks. A typed helper that returns raw bits (the `try_property_scalar` pattern) should bring both to about 1-3 µs (est.).

## 1. Platform facts used (from the sdkconfig and ELF of this build)

- 240 MHz, 2 cores, FreeRTOS SMP. C built with -Os. Rust esp32s3 crate profile opt-level "s", codegen-units 1, panic=abort. The crate-level `lto=false` vs root `lto=true` is **worth verifying**: it decides whether runtime helpers can be inlined across crates.
- ICache 16 KB 8-way with 32 B lines; DCache 32 KB 8-way with 32 B lines. Flash runs QIO at 80 MHz. All `uvm_aot_*` helpers and the whole runtime execute from flash through the ICache.
- `CONFIG_SPIRAM_MALLOC_ALWAYSINTERNAL=16384`, so every allocation in these cases lands in internal DRAM. **The idea that PSRAM placement slows the small strings is refuted for this build.** (`sdkconfig.network.defaults` sets 256 instead, so network apps put blocks of 256 B or more in PSRAM.)
- `malloc`, `free`, `heap_caps_*`, `multi_heap_*`, `tlsf_*` and the `__atomic_*` libcalls live in IRAM, so they cannot take I-cache misses. The malloc chain is `malloc` → `heap_caps_malloc_default` → `heap_caps_malloc_base` → `heap_caps_aligned_alloc_base`, which loops over priorities and registered heaps. It then calls `multi_heap_malloc`, which takes the heap spinlock with interrupts masked, and then `tlsf_malloc`. Free goes `heap_caps_free` (finds the heap by address) → `multi_heap_free` (lock) → `tlsf_free`. Chains run about 6-12 calls deep under the AOT helper, which causes windowed-ABI overflow and underflow exceptions.
- `AtomicBool` loads compile to `__atomic_load_1` libcalls, because Xtensa only has 32-bit S32C1I and `CONFIG_STDATOMIC_S32C1I_SPIRAM_WORKAROUND=y`. Each libcall executes about 15 instructions and 3 `memw`. `Machine::tick` and `Machine::checkpoint` each make 2 of them through `ExecutionControl::failure()`.
- No double-precision FPU. Every `fcmp` and `fadd` on a JS number is a soft-float libcall. The empty loop (1 soft fcmp + 2 soft fadd + branch) costs 0.686 µs, about 165 cycles (measured).

Code sizes (ELF, bytes): `Machine::tick` 243, `uvm_aot_move` 203, `uvm_aot_const` 183, `uvm_aot_eq` 266, `uvm_aot_add` 454, `uvm_aot_checkpoint` 229, `uvm_aot_value_op` 1510, `uvm_aot_buffer_op` 1194, `Machine::assign` 327, `Value::clone` 555, `<Value as PartialEq>::eq` 313, `Registry::dispatch` **14,320** (prologue `entry a1, 0x200`, a 512-byte frame), `buffers::operation_with` **15,422**, `collection_operation` 3,287, `JsonParser::value` 2,469, `JsonParser::text` 709, `Registry::put` 2,361, `Registry::set` 1,874, `Scheduler::storage_bytes` 884, dec2flt `parse_number` 853, `String::from_utf16` 335, `new_object` 306, `collect_cycles_if_needed` 310, `tlsf_malloc` 809, `tlsf_free` 792. Strict bodies: fn_23 1,397, fn_24 2,498, fn_25 1,827.

## 2. Cost model (calibrated on the three strict cases)

Per-iteration counts come from `tools/ops.py` and `tools/fast.py` (copied to [board-evidence/tools/](board-evidence/tools/)) run over `application.ll`. Two unknowns:
- x = one strict instruction = `uvm_aot_tick` + one boxed numeric helper (`move`/`const` number, `lt`, `condition`, `add` number, `eq` on numbers or interned values).
- y = extra cost of a string clone in CONST/MOVE/display, plus the `free` of the overwritten String.

| case | x count | y count | measured |
|---|---|---|---|
| E string-equals | 17 | 2 | 46.2 |
| C string-concat | 17 | 5.5 | 82.1 |
| S string-switch-6 | 34 | 7 | 120.1 |

From E and C: 3.5 y = 35.9, so **y ≈ 10.3 µs (≈ 2,470 cycles)** and **x ≈ 1.51 µs (≈ 360 cycles)**. This predicts S = 34·1.51 + 7·10.26 = **123.2 µs vs 120.1 measured (+2.6 %)**. The model therefore holds on a case it was not fitted to.

Sub-costs (est., from instruction counts in the disassembly at about 1.1-1.3 CPI with warm caches):
- `uvm_aot_tick` → `Machine::tick`: sets the failure position, makes 2 `__atomic_load_1` libcalls (`control.failure()`), checks the budget and function/pc bounds, and increments `metrics.instructions`. About 90 instructions with 6 `memw` → **≈0.5-0.6 µs**.
- Numeric `uvm_aot_move`/`const`: `perform::<OP>` → `operation` → out-of-line `Value::clone` → `Machine::assign` (MAX_STRING_BYTES and register_strings growth checks, then the old value's drop glue, then a 24-byte ROM memcpy at 0x400011f4). About 150 instructions → **≈0.9-1.0 µs**. Tick plus helper ≈ x. Consistent.
- `uvm_aot_checkpoint` (effect or group): **≈0.5 µs**, including the same 2 atomic libcalls.
- `uvm_aot_set_number` flush: `set_scalar` → `assign` → **≈0.6-0.8 µs**.
- `uvm_aot_value_op` / `uvm_aot_buffer_op` entry overhead, before any work: the operand decode; a **32-iteration loop** that fills a `[&Value; 32]` slice with a static `undefined` (counted at 0x420560d5..de, about 130 instructions); `Machine::perform`'s `collect_cycles_if_needed` check (opcodes 35..=59); `retained_storage` invalidation; and the `needs_storage_budget` test → **≈1-1.5 µs** (est.).
- y ≈ 10.3 µs = malloc + free + Rust glue (`String::clone` → `__rust_alloc` → `malloc`, then `drop` → `__rust_dealloc` → `free`) at a call depth of about 12 with window spills. The direct-call case (0.488 µs for a whole call) shows the CPU is fast when it avoids this path. **The 10 µs heap round trip is the dominant per-object cost on this board.**

## 3. Per-case traces

### 3.1 string-equals: 46.2 µs (fn 23, strict)

Source: `const word = holder.word` (before the loop); then `for (...) if (word === 'gamma') sum += i`.
Fast path entry: the `holder.word` load runs `uvm_aot_try_property_scalar(ctx, ..., 11)`, which returns 4 (declined: the value is not scalar). That falls to `uvm_aot_fn_3` (`__get_property`). `try_get_number` on the destination fails because the S0.2 ADD/EQ rule forced a Number guard on the EQ operand, so `uvm_aot_enter_strict(6)` runs and the rest of the call executes in `uvm_aot_fn_23_strict`.
Per iteration, strict pcs 13-29: **17 `uvm_aot_tick` + 16 helpers**: move ×8, const ×2, lt, condition ×2, eq, add ×2.
- pc17 `move r19 <- r9`: `Value::clone` of `String("gamma")` (malloc 5 B + memcpy). The `assign` frees r19's previous String.
- pc18 `const r12 <- 'gamma'` (constant 11): `constants[11].clone()` (malloc + memcpy). The `assign` frees the previous clone.
- `eq` → `<Value as PartialEq>::eq` → `String == String` (length compare + 5-byte memcmp; cheap). Writes `Bool` and drops the old Bool.
- The other helpers are numeric: i < n, sum += i, i++, register shuffles.

Cost: 17·1.51 + 2·10.3 = 46.3 µs. **45 % is the two string clones; the rest is strict per-instruction overhead.** A native compare with the loop in registers would be well under 1 µs.

### 3.2 string-switch-6: 120.1 µs (fn 24, strict)

Source: `switch (word)` with 6 cases. 'gamma' is the last case, so all 6 comparisons run.
Path: pcs 13-20, 22-24, 26-28, 30-32, 34-36, 38-41, 68-77 = **34 ticks + 31 helpers** (move ×8, const ×7 of which 6 are string case labels, eq ×6, condition ×7, lt, add ×2). The jumps at pcs 41, 72 and 77 are native.
For each case label: `const rK <- 'label'` (malloc + memcpy, frees the previous label clone), `eq`, then `condition`. Add one string `move` of `word`.
Cost: 34·1.51 + 7·10.3 = 123 µs (prediction, -3 %). **About 60 % of the time goes to materialising string constants that are only compared and then thrown away.**

### 3.3 string-concat: 82.1 µs (fn 25, strict)

Source: `joined = left + right` ('hello' + 'world').
Per iteration, pcs 21-37: **17 ticks + 16 helpers** (move ×10, lt, condition, add ×3, const).
String events:
1. `move r21 <- r9` 'hello' clones (malloc), and the old r21 is freed.
2. `move r22 <- r11` 'world' clones the same way.
3. `add` (pc27) → `operation::<4>`: `left.display()` (malloc of an owned copy of 'hello'), `right.display()` (malloc), `push_str` on the 5-byte buffer (**realloc** 5 → 10 = malloc + copy + free), `free` of the right copy, then `assign` frees the old r23 'helloworld'.
4. `move r5 <- r23` 'helloworld' clones (malloc), and the old r5 is freed.

That is about 5 malloc/free pairs plus a realloc, which the model treats as 5.5 y. Cost: 17·1.51 + 5.5·10.3 = 82.4 µs. **About 70 % is allocator traffic**, and only one of those allocations (the result) is semantically needed.

### 3.4 map-get: 49.0 µs (fn 26, fast)

Source: `sum += rooms.get(key) ?? 0`. `rooms` is a Map with 8 string keys; `key` = 'kitchen', the 3rd entry.
Fast path per iteration (pcs 19-28, 31, 32): **1 effect checkpoint** (pc19), **1 `set_number` flush** (r15), **12 ticks**, **8 moves**, `value_op 161` (Map.prototype.get), `value_op 33` (nullish test), `condition`, `uvm_aot_add` as a boxed helper, then a native fcmp and fadd.
- Two moves (pc21 `r8 <- r7` and pc23 `r20 <- r8`) **clone the 'kitchen' string**: 2 malloc/free pairs.
- Two moves Rc-clone the Map (refcount inc/dec only; the old register's drop is a dec).
- `value_op 161` → `Registry::dispatch` (14 KB match, 512 B frame) → `collection_operation` → `Table::find`, a linear `position(same_value_zero)` over `Vec<Entry>`. That is 3 compares: 2 length or byte mismatches, then a 7-byte memcmp. The op returns `entry.value.clone()` (Number, no allocation) and runs `assign`. Op 161 is exempt from `needs_storage_budget`.
- `value_op 33` (`??`) is generic dispatch for a nullish test on a Number.

Cost (est.): 12 ticks·0.55 + 6 non-string moves·0.95 + 2·10.3 + ckpt 0.5 + flush 0.7 + value_op 161 ≈ 3 + value_op 33 ≈ 2 + condition 0.9 + add 1.0 + native 0.7 ≈ **41-42 µs vs 49 measured**. I attribute the remaining ~16 % to the unmodelled dispatch/frame cost of `Registry::dispatch` (512 B window frame and jump-table entry) and to I-cache refills in its 14 KB body (est.). **The linear scan is not the problem at 8 entries: about 42 % is the two key clones and about 30 % is ticks, moves and flushes.**

### 3.5 buffer-index-read: 16.1 µs (fn 27, fast)

Source: `sum += data[i]` over a 256-byte Buffer.
Per element: **3 effect checkpoints** (pcs 24, 26, 28); **about 5 `set_number` flushes** (r11, r20, r24 at pc24, r25 at pc26, r27 at pc28); **3 ticks**; **2 moves** (Rc clones of the ByteView: `r4 <- r5` and `r26 <- r4`, each an inc plus a dec on drop of the old value); `uvm_aot_buffer_op` op 7. The result reload uses `try_get_number`, then a native soft fcmp and 2 soft fadds.
- `buffer_op 7` → `Machine::perform` → `buffer_operation` (32-slot slice, `needs_storage_budget` → exempt) → `operation_with` (15 KB match) → `view()` → `indexed_position()`. The index check uses soft-float `is_finite`, `fract` and a compare, about 3-4 soft-float libcalls of 50-100 cycles each. Then `get()` (`u8 → f64`, `__floatunsidf`) and `assign` of a Number.
- No allocations.

Cost (est.): ckpt 1.5 + flushes 3-4 + ticks 1.65 + moves 1.9 + buffer_op 2.5-4 + reload and native 0.9 ≈ **11.5-13.9 µs vs 16.8 raw (16.1 net)**. The ~20-30 % residual is consistent with window spills at helper depth 7 or more, plus I-cache refills in the 15 KB `operation_with` (est., unverified). **None of this work is essential: the read itself is a bounds check and one byte load.**

### 3.6 buffer-readInt16LE: 23.8 µs (fn 28, fast)

Source: `sum += data.readInt16LE(4)`.
Per iteration: **3 effect checkpoints** (pcs 13, 18, 22); **7 flushes**; **6 ticks** (pcs 13, 14, 18, 22, 23, 24); **4 moves** (2 numbers, 2 buffer Rc clones); `buffer_op 26` with arguments (buffer, 3, 4, true); `uvm_aot_add` **as a boxed helper**; then a native fcmp and fadd.
- **Wasted flushes:** the constants r15 = 4.0, r16 = true and r17 = 3.0 are re-stored and marked dirty every iteration, so they produce 5 `set_number` and 2 `set_bool` calls even though their boxed values never change.
- `buffer_op 26`: offset validation in soft float, a 2-byte read, `i16 → f64`, and `assign`.

Cost (est.): ticks 3.3 + ckpts 1.65 + flushes 4.2-5.6 + moves 3.8 + add 1.0 + buffer_op 2.5-4 + native 0.7 ≈ **17-20 µs vs 23.8**. The same ~20-30 % residual appears as in 3.5. **About 75 % of the modelled cost is bookkeeping (ticks, checkpoints, flushes, moves) around one 2-byte load.**

### 3.7 json-parse: 701 µs (fn 30, fast)

Source: `latest = JSON.parse(holder.text) as Device` with text `{"id":7,"name":"lamp","on":true}` (33 B).
Fast loop body (counted, pc35-pc43): group-checkpoint test (native compare), soft fcmp, **effect checkpoint** pc39, **2 flushes** (r20, r24), then:
- pc39 `move r4 <- r5`: **clones the 33-byte text** (malloc).
- pc40 `move r7 <- r4`: **clones it again** (malloc; the previous r7 copy is freed).
- pc41 `uvm_aot_value_op(ctx, 4, 129, 0x10007)`: JSON.parse of r7 into r4 (overwrites a text clone, so free).
- pc42 `move r6 <- r4`: Rc clone of the new object. The old Device loses its last strong reference and its contents are dropped.
- Native fadds at pcs 45/49, 4 ticks in total.

Inside `value_op 129` (HEAD `runtime/src/values.rs`, line 1468 `129 => JsonParser::new(string(args[0])?).parse(self, other)`):
1. `value_operation`: op 129 needs the storage budget, so it computes `other = live + register + suspended + native.non_value_storage_bytes()`. `non_value_storage_bytes` includes `Scheduler::storage_bytes`, a **walk of all async cells, closures, promises, tasks and reactions** (this benchmark has dozens of module-binding cells and about 40 closures), plus buffers and native async. Est. 5-10 µs.
2. `Machine::perform` → `collect_cycles_if_needed`. `tracked_gc_nodes()` counts objects + arrays + tables + iterators + **async cells + closures** + promises, which is well over 64 here. Each parse makes one `new_object` (`allocations += 1`), so **a full cycle collection runs every 64 parses**: a `Graph` with `HashMap<(u8,usize),usize>` (std SipHash-1-3, 64-bit arithmetic emulated on 32-bit Xtensa) and a trace of every container value, including both 256-entry arrays. Est. 0.5-1 ms per collection, so **≈8-16 µs amortised per parse**.
3. `JsonParser::parse` → `registry.with_storage_scope(...)` → **`self.storage_bytes()`, a full scan of all objects, arrays, tables and iterators**. The array fold (counted at 0x4201db2c) costs about 12 instructions per Value, over at least 512 array values plus objects and the 8-entry table. About 6-8k instructions → **≈25-40 µs per parse**, even though the parse adds about 200 bytes.
4. `new_object` → `room()` runs `retain` over the objects, arrays, tables and iterators Vecs (≈1-3 µs). It then makes **malloc #1** (the `Rc<RefCell<Object>>` box) and pushes a `Weak`.
5. For each key ("id", "name", "on") `text()` builds a `Vec<u16>` via `encode_utf16` (**malloc**), then `utf16()` → `String::from_utf16` (**malloc**), then frees the Vec. `registry.set(&obj, key, item)` takes the non-direct path for Shaped objects: `property()` walk, `iter().find`, `Property::data`, **`value.clone()`**, then `put`. `put` runs `find` twice, `check_growth`, the shape transition (cached `next` Weak, FNV) and `shapes.push`. The key String is dropped (**free**) because the shape already owns the name. Total: **6 mallocs for keys**.
6. The value "lamp": `text()` makes 2 mallocs, the Vec is freed, `set` clones it (**+1 malloc**), and the original is freed. Total: **3 mallocs**.
7. `7` → dec2flt `parse_number` (soft-float path, est. 1-2 µs). `true` is a literal.
8. Slots Vec: **1 malloc** on the first push.
9. Drop of the previous Device: frees its slots Vec and the "lamp" String. Its Rc box is freed later, when `room()` retains away the dead Weak.

Malloc/free pairs per parse ≈ 2 (text moves) + 6 (keys) + 3 ("lamp") + 1 (object box) + 1 (slots) = **13**.

Budget (est.):

| item | µs |
|---|---|
| 13 malloc/free pairs at ~8-10.3 | 105-135 |
| `storage_bytes()` full scan | 25-40 |
| `non_value_storage_bytes()` / scheduler scan | 5-10 |
| GC every 64 parses (amortised) | 8-16 |
| parser, set/put ×3, shapes, dec2flt, room(), drop glue (≈4-6k instr) | 20-30 |
| loop: 4 ticks, ckpt, 2 flushes, Rc move, value_op entry | 5-7 |
| **total modelled** | **≈170-240** |

**Measured 701 µs, so about 460-530 µs (≈ 2/3) is unexplained.** Hypotheses, most likely first:
- **H1 – I-cache capacity misses.** One parse walks `Registry::dispatch` (14.3 KB body, 512 B frame), `value_op`, `perform`, `value_operation`, both storage scans, `room`, `new_object`, `JsonParser::{value,text,space,take}`, `from_utf16`, `set`, `put`, shapes and FNV, dec2flt, the drop glue of Value/Object/RefCell/Rc, the GC entry, and the per-iteration helpers. The loop touches each of them once, so the dynamic working set plausibly exceeds the 16 KB ICache, and every parse refetches it. A 32 B line from QIO 80 MHz flash costs roughly 100-250 cycles. 460 µs is about 110k cycles, which would mean roughly 450-1,100 line misses, or 14-35 KB fetched per parse. This is plausible but unproven. It would also explain the 16-30 % residuals in 3.4-3.6, which touch fewer large functions.
- **H2 – the GC costs more than estimated**, or runs more often than every 64 parses, because other `allocations` counters (async, generators) also increment. Check: `gc.attempts` before and after N parses.
- **H3 – the scans cost more than estimated**, if the scanned arrays hold nested objects or strings (more `RefCell` borrows per value).
- **H4 – hidden allocations** inside shapes (`remember()` VecDeque churn, HashMap growth). Instrument with a malloc counter.

## 4. Fixes (none changes UVM37 or the package format). All gains are estimates.

Order: performance first, then RAM, then flash. Prefer compile-time decisions in the builder or AOT.

### F1 – S0.2 ADD/EQ guard rule (phase 2 is on it)
Do not force Number onto ADD or EQ/STRICT_EQ inputs whose kind is not proven. In fast code, call `uvm_aot_eq` or `uvm_aot_add` for dynamic operands and keep the function fast. Never `enter_strict` because a non-numeric string reached a comparison. Strict-mode instruction charges stay exact. Fast code loses only the per-instruction strict overhead.
- string-equals 46 → **≈24-27** (the 2 clones remain); string-switch 120 → **≈85**; string-concat 82 → **≈62-66**. Most of what remains is F2.

### F2 – S0.4 shared and immortal strings (biggest single lever)
Make `Value::String` a header-based shared string (owner-thread `Rc<str>`-style, non-atomic), with **immortal constant-pool strings** that borrow package bytes. In fixed AOT those bytes are already in flash; in safe loaders they stay in the loaded package. Then:
- CONST and MOVE become a pointer copy plus a non-atomic count increment, with no malloc. Overwriting a register decrements the count, with no free unless the count reaches zero.
- Equality: same pointer → true; different length → false; otherwise memcmp. `same_value_zero` in Map lookup gets the same fast path.
- Thread transfer and `frozen.rs` keep copying into owned bytes as today; no cross-thread sharing of the Rc.
- Register and string quota accounting must charge shared bytes once, as Buffer aliasing already does.

Gains: string-equals −20 µs, string-switch −72 µs, string-concat ≈−40 µs (the result still needs one allocation, see F3), map-get −20 µs, json-parse −20 µs (the two text clones). With F1: string-equals **≈4-5 µs**, string-switch **≈12-14 µs**, map-get **≈28 µs**.

### F3 – Concatenation with one allocation, or none
In `operation::<4>`, for `String + String`, call `String::with_capacity(a.len() + b.len())` and push both: 1 malloc instead of 3 plus a realloc, and no `display()` copies. Better: when the destination register holds a uniquely owned string with enough capacity, which is the steady state of `joined = left + right`, `clear()` it and append in place: 0 mallocs. With F2, `move r5 <- r23` is a refcount bump.
- string-concat with F1 and F2 → **≈12-15 µs**; with in-place reuse → **≈2-4 µs**.

### F4 – Fused string compare and switch in fast code
The AOT sees the pattern `const rK <- strconst; eq rD, rX, rK; condition rD` where rK is dead afterwards. Emit one `uvm_aot_eq_const(ctx, rX, const_id) -> i32` that compares in place against the constant (length precheck, then memcmp) and branch natively on the result. For a run of such tests on the same rX (a switch), emit `uvm_aot_switch_str(ctx, rX, table_id) -> case index`, with a table built at AOT time sorted by length (or first byte, or a precomputed FNV) and a native `switch` on the index. **Fast path only.** The strict path keeps its exact per-instruction charges.
- string-switch → **≈1-3 µs**; string-equals → **≈1-2 µs** (with F1 and S0.3).

### F5 – S0.3 batched polls and cheaper control flags (phase 2 is on it)
- Replace per-pc `uvm_aot_tick` in fast code with a local counter and a poll of one interrupt word at loop back-edges or helper groups, as designed.
- Independently of S0.3: change the `ExecutionControl` flags from `AtomicBool` to one `AtomicU32` word in internal RAM. 32-bit atomic loads are a native `l32i` with no `__atomic_load_1` libcall and no critical section. Fold the two flags into bits of that word: `tick` and `checkpoint` drop from 2 libcalls to 1 load.
- Make `uvm_aot_fast_enabled` a constant for fixed firmware without an explicit budget (S0.1).
- Gains: about 0.3-0.5 µs per tick or checkpoint removed. map-get −5 to −6 µs, readInt16 −4 µs, buffer-index −2.5 µs, json-parse −2 µs.

### F6 – Flush hygiene in `_fast`
- Flush only the registers the next helper **reads**. Flush the remaining dirty live registers **lazily on slow exits** (helper failure, `enter_strict`, throw, await or suspend). The fail blocks already have the SSA values, so they can store them before calling out.
- Track the "boxed value already equals constant" state per register. Re-storing an unchanged constant (r15 = 4.0, r16 = true, r17 = 3.0) must not set dirty, or the AOT should hoist those constant registers out of the loop.
- readInt16: 7 → about 1 flush, **−3.5 to −4.5 µs**. buffer-index: 5 → 1, **−2.5 µs**. json-parse −1.4 µs. map-get −0.7 µs.

### F7 – Typed buffer helpers that return raw bits
Add `uvm_aot_try_buffer_index(ctx, reg, f64 index, *out_f64) -> i32` and `uvm_aot_try_buffer_read(ctx, reg, op, f64 offset, *out_f64) -> i32`, modelled on `try_property_scalar`. They:
- check the register kind (Buffer or ByteView) by reference, with no Rc clone;
- check that the index is an integer **using bit operations on the IEEE bits**, not soft-float `fract` or `is_finite`;
- bounds-check, load, convert, and write the f64 bits to `out`;
- create no Value, run no `assign`, build no 32-slot slice, run no budget check and no `collect_cycles` check;
- decline (return 4) to the existing `buffer_op` path for anything unusual.

The compiler-introduced `move` copies of the view register (`r4 <- r5`, `r26 <- r4`) can then be copy-propagated in fast code, provided the register is materialised on slow exits.
- buffer-index-read 16.1 → **≈1-2 µs**; readInt16LE 23.8 → **≈1.5-3 µs** (with F5 and F6).

### F8 – JSON.parse
Fixes:
- (a) **Remove the per-parse full `storage_bytes()` scan.** `with_storage_scope` should start from the maintained bound (`retained_storage_bound` / `storage_bound()`) and charge parse growth through the existing `check_growth`, rescanning only when the bound would exceed the quota. Saves **25-40 µs**.
- (b) **Maintain `non_value_storage_bytes()` incrementally.** Its scheduler, cell and closure walk should not run per budgeted operation. Saves **5-10 µs**.
- (c) **`text()` fast path.** The input is already `&str`, and '"' and '\\' are ASCII, so slices between them are valid UTF-8. Build the String directly from the slice (1 malloc), and append escapes into a `String` (decoding `\u` pairs into chars). Drop `Vec<u16>`, `encode_utf16` and `from_utf16`. Saves 4 mallocs per parse, **≈35-40 µs**.
- (d) **Keys without allocation.** Parse an escape-free key as a borrowed `&str`. Look up the shape transition with `&str` first, and allocate a String only when the shape needs a new name. Saves 3 mallocs, **≈25-30 µs**.
- (e) **Move, don't clone, in `set`.** `Registry::set` clones the value and then drops the original; take it by value. Saves 1 malloc, **≈8-10 µs**.
- (f) **Direct put for parser-fresh objects.** A plain new object has no accessors and an `Object.prototype`/null chain known to the parser, so skip the `property()` walk and the double `find`. Keep the duplicate-key overwrite check. Saves **2-5 µs**.
- (g) **Small-integer fast path before dec2flt.** For at most 15 digits with no '.' or 'e', parse to u64 and convert to f64 exactly. Saves 1-2 µs and keeps dec2flt out of the ICache.
- (h) **F2.** No text clones on `move`, saving about 20 µs.
- (i) **GC trigger.** Exclude immortal module-binding cells and closures from `tracked_gc_nodes()`'s 64-node gate, or weight `allocations` by actually cyclic-capable allocations. Better: if a fresh JSON object graph is acyclic by construction (a tree), do not count it toward `ALLOCATION_INTERVAL`. Saves **8-16 µs**, and the same fix applies to class-allocation, where every `new` counts toward the 64.

Malloc pairs per parse would fall from 13 to about 3 (object box, slots, "lamp"). The modelled part would drop from about 200 to **≈40-60 µs**. If H1 holds, the unexplained part shrinks as code footprint shrinks, especially from (a), (b), (c) and (g). **Overall est.: 701 → 120-300 µs.** The range is wide until H1 is measured.

### F9 – Map.get
- With F2 the key comparisons become pointer-equal for constant keys.
- Add a typed `uvm_aot_try_map_get_number(ctx, map_reg, key_reg, *out) -> found/declined` for the pattern `map.get(k) ?? number`. That removes `value_op 33`, the `condition` and the boxed `add`.
- **map-get 49 → ≈3-6 µs** (with F1, F2 and F5).
- For maps above about 16 entries, add a lazily built hash index beside the insertion-ordered `Vec<Entry>` (u16 indices with FNV, or a hash cached in the shared-string header). That costs RAM only, about 4-8 B per entry, for large maps. It is not needed for this benchmark.

### F10 – value_op/buffer_op entry overhead
- Remove the 32-iteration `[&Value; 32]` initialisation. The operands are a contiguous register range (`c = base | count << 16`; 0x10007 = base 7, count 1), so pass `&registers[base..base + count]` directly, or use `MaybeUninit`. Saves ≈0.5 µs per call.
- Split the cold families out of `Registry::dispatch` (`#[cold]`, `#[inline(never)]` per family) so the hot ops get a small frame instead of `entry a1, 0x200` and a smaller I-cache footprint.

### F11 – Allocator front end (if section 5 confirms ~10 µs per pair)
Add a Rust `#[global_allocator]` front end with size classes of 8-64 B, kept in internal RAM free lists guarded by a single native 32-bit CAS (S32C1I). It falls back to `heap_caps_malloc` for other sizes. That avoids the `heap_caps` heap iteration and the interrupt-masked `multi_heap` lock.
- Est.: **10 µs → 1-2 µs per pair.** This helps every case with allocations, beyond this benchmark.
- Cost: bounded cached RAM, for example a 4-8 KB cap. Logical quotas are unaffected.
- Measure first (section 5).

### F12 – Code placement and build configuration (measure-driven)
- Put the hot fast-path helpers in IRAM with `#[link_section = ".iram1.uvm_hot"]`: poll/tick, checkpoint, `set_number`, `try_property_scalar`, the F4, F7 and F9 typed helpers, and `assign`/`Value::drop` fast paths. They are small (a few KB of IRAM).
- Try `CONFIG_ESP32S3_INSTRUCTION_CACHE_32KB=y`; it uses 16 KB more internal SRAM.
- Try `opt-level = 2` for `uvm_runtime` only. Flash is the last priority. `Value::clone`, `assign` and the drop glue are currently out of line under "s".
- Verify that firmware builds actually use LTO across `uvm_runtime` and the AOT glue.

### Projected per-case results (est., cumulative)

| case | now | F1 (phase 2) | + F2/F3/F5/F6 | + typed helpers (F4/F7/F9) |
|---|---|---|---|---|
| string-equals | 46.2 | ≈25 | ≈4-5 | ≈1-2 |
| string-switch-6 | 120.1 | ≈85 | ≈12-14 | ≈1-3 |
| string-concat | 82.1 | ≈64 | ≈12-15 (≈2-4 in place) | same |
| map-get | 49.0 | 49 | ≈20-22 | ≈3-6 |
| buffer-index-read | 16.1 | 16 | ≈10-11 | ≈1-2 |
| buffer-readInt16LE | 23.8 | 24 | ≈14-16 | ≈1.5-3 |
| json-parse | 701 | 701 | F8 + F2: ≈120-300 | — |

## 5. Verification (to confirm the model before or while implementing)

1. **Allocator microbench** in a bench app (not `--profile`): CCOUNT around `malloc(8)/free` ×1000 and around `heap_caps_malloc(8, MALLOC_CAP_INTERNAL)/free`. If the pair costs about 8-10 µs, y is confirmed as allocator cost and F11 is worth doing. If it costs about 2 µs, y is mostly Rust glue and window spills, and F2 matters even more.
2. **Strict vs fast split:** after F1 lands, string-equals should drop to about 24-27 µs. If it does not, x is mis-attributed.
3. **json-parse I-cache test:** (a) rebuild with the 32 KB ICache and re-run. A large drop (more than 150 µs) supports H1. (b) Use the ESP32-S3 `perfmon` component, or Xtensa performance counters, for ICache-miss and window-exception counts over N parses. (c) Read `gc.attempts` before and after N parses to pin down H2. (d) A malloc counter (a wrapper around `__rust_alloc`) checks the 13-pair count (H4).
4. Re-run buffer-index-read with a CCOUNT split of `buffer_op` vs the rest to size the 20-30 % residual.

## 6. File and function references (HEAD)

- AOT guard rule: `aot/src/scalar.rs` `input_candidates`, which forces Number on ADD and EQ.
- Fast-to-strict switch: `runtime/src/aot.rs` (`uvm_aot_try_property_scalar`, `uvm_aot_enter_strict`).
- Helper macro: `runtime/src/aot.rs` `operation!`. The opcode mapping is const=0, move=3, add=4, eq=9, lt=10, native_call=35, cell_get=38, buffer_op=54, value_op=55.
- `runtime/src/execution.rs`: `Machine::tick`, `checkpoint`, `assign`, `perform` (`collect_cycles_if_needed` for 35..=59), `operation::<0/3/4/9>`.
- `runtime/src/system.rs`: `ExecutionControl::failure()` (2 `AtomicBool` Acquire loads).
- `runtime/src/lib.rs`: `enum Value` (`String(String)`), `retained_storage_bound`, `non_value_storage_bytes`.
- `runtime/src/values.rs`: line 1468 (op 129); `JsonParser::parse` → `with_storage_scope` → `storage_bytes()`; `text()` (around line 2248, Vec<u16> round trip); `utf16()` (line 1739); `Registry::set` / `put` / `room` / `new_object`.
- `runtime/src/gc.rs`: `collect_cycles_if_needed` (64-node and 64-allocation gate; `tracked_gc_nodes` counts cells and closures), `Graph` (SipHash `HashMap`).
- `runtime/src/collections.rs`: `Table::find` (linear `same_value_zero`).
- `runtime/src/buffers.rs`: op 7 (`view` / `indexed_position` / `get`), op 26, and the `needs_storage_budget` exemptions.
