<!-- SilicTS planning document. Project license not selected. -->

> Provenance: copied on 2026-12-11 from the session scratchpad file `hotspots/classes.md`, which is temporary. The content is unchanged except that scratch paths were rewritten to the copies in `docs/plans/design/`, or marked "evidence not preserved".

# Board hotspots: classes and methods (ESP32-S3, phase-1 AOT firmware)

Cases: `method-call`, `class-field-read`, `class-field-write`, `class-allocation`. `object-field-read` is the contrast case.
Labels:
- **(measured)**: board data. This is the baseline below, or the sampling-profiler runs described in §1.
- **(static)**: counted from `out/p1/benchmark/application.ll`, the `.uvm` constants, or HEAD sources.
- **(est.)**: an estimate.

Nothing in the main checkout was edited or built.

## 0. Summary

1. **Flash instruction fetch is the largest cost in every slow case (measured).** The Xtensa counters put instruction-fetch stall cycles at:

   | Case | Instruction-fetch stall | Per op |
   |---|---|---|
   | method-call | 73% | 538 µs |
   | class-allocation | 53% | 3.67 ms |
   | class-field-read | 47% | 82 µs |
   | class-field-write | 38% | 57 µs |
   | object-field-read | 4% | 1.4 µs |

   - The executed code of the slow paths no longer fits the 16 KB flash I-cache (`CONFIG_ESP32S3_INSTRUCTION_CACHE_16KB`, 32-byte lines, QIO 80 MHz flash).
   - object-field-read runs the same loop IR, and its code fits.
   - Instruction counts per op (measured):

     | Case | Instructions per op |
     |---|---|
     | object-field-read | 5.0k |
     | class-field-read | 13.9k |
     | class-field-write | 14.6k |
     | method-call | 31.0k |
     | class-allocation | 516k |

2. **Why class-field-read costs 4.5x object-field-read.** Class instances are `Properties::Dictionary`, so the AOT own-slot property kernel declines.
   - `new_object` gives every object that has a prototype `Properties::default()` (`runtime/src/values.rs:671-681`). `cache_identity()` is `None` for dictionaries (`object_shapes.rs:262`), and `cached_slot` then returns `None` (`object_shapes.rs:536`).
   - The read therefore runs the generic `__get_property` bytecode function (fn 3) as a real frame: prepare_call, 10 ticks, 2 prototype-chain walks, 3 extra key-string copies, then finish_call.
   - Measured result: 2.8x the instructions, 2.5x the allocations, and 82 µs of new flash stalls.
3. **Why method-call costs about 1,430x direct-call (696.5 / 0.488).**
   - **direct-call** is an inlined scalar kernel: about 117 cycles.
   - **method-call** does all of the following (measured unless marked):
     - a generic `__get_property` frame to find `twice` on the prototype (27%, 202 µs), because the receiver is a dictionary and the value is a Callable;
     - `invoke_method → invoke_receiver → call_values → child Machine → run_current → fn_9` (42%, 307 µs; the callee body is only 4%, 32 µs);
     - 10 malloc/free pairs (19%, 138 µs; 5 key strings and 5 vectors);
     - 1,113 call instructions and 247 window exceptions per op;
     - about 500 flash line fills per call (est. from 129k stall cycles).
4. **class-allocation (6.9 ms) is mostly class-lowering overhead.**
   - The undecorated `Point` constructor runs decorator scaffolding. It reads class metadata, loops over empty initializer lists and defines fields. That costs:
     - 21 generic `__get_property` frames (1.87 ms, about 89 µs each, measured);
     - 3 generic `__set_property` frames (285 µs);
     - 122 allocations (measured).
   - Its fast body enters strict mode at pc 30 on every call (static; the profile confirms that 70.7% of samples are in `uvm_aot_fn_7_strict`).
   - Every container allocation, push and define runs a full heap scan in `check_growth`. Storage scans take 17% (1.18 ms, measured), and their cost grows with the application's heap.
5. **No package-format change is needed for the large wins (all est.):**
   - **F1:** let the own-slot kernel hit class instances. class-field-read/write fall from 155/138 µs to about 35-45 µs; the measured object-field-read path is the template.
   - **F2:** frame-free prototype and array lookups in the property kernel. method-call loses about 200-300 µs, and most constructor frames go away.
   - **F3:** shared (non-copying) strings. Removes 5 of 5, 5 of 10 and about 114 of 122 allocations.
   - **F4:** a lean invoke path. Removes 4-5 allocations per call.
   - **F5:** incremental storage bound instead of a heap scan per allocation. Saves about 1.1 ms per `new`.
   - **F7:** decorator-free class lowering for undecorated classes. Saves about 4-5.5 ms per `new`. It is compiler-only and uses the same opcodes.
   - **F8:** IRAM placement of the measured hot runtime helpers, or a 32 KB I-cache. Attacks the 38-73% stall share directly.
6. **Measurement caution.** The profiling build moved code addresses, and the same cases then ran 0-12% slower, with closure-call 59% slower (measured). While hot paths straddle the cache capacity, a ±3% bench gate measures code layout as much as code quality.

## 1. Inputs and method

### Board baseline

Phase-1 firmware `out/p1/benchmark`, ES3C28P, µs per op with the empty loop subtracted (from the task):

| Case | µs/op |
|---|---|
| direct-call | 0.488 |
| method-call | 696.5 |
| class-field-read | 155.3 |
| class-field-write | 138.1 |
| object-field-read | 34.4 |
| class-allocation | 6943 |

### Static analysis

- `out/p1/benchmark/application.ll` (native IR), `application.rs` (kernel tables), `benchmark.uvm` (constant table, decoded at offset 16) and `examples/benchmark/main.ts`.
- HEAD sources: snapshots `head_*.rs` in this directory; the working tree is being changed by phase 2.
- Function ids:

  | Id | Function |
  |---|---|
  | 3 | `__get_property` |
  | 6 | `__set_property` |
  | 7 | `Point_constructor` |
  | 9 | `Scaler.twice` |
  | 15 | methodCall |
  | 16 | classFieldRead |
  | 17 | classFieldWrite |
  | 18 | objectFieldRead |
  | 29 | classAllocation |
  | 31 | `twice` (scalar kernel) |

- `application.rs` declares exactly 2 property kernels: GET on fn 3 and SET on fn 6. Only fn 31 has a scalar kernel.

### Board profile (measured)

The data comes from another hotspot agent's sampling-profiler build: `hotspots/prof/fw-hs/firmware.elf`, instrumentation in `hotspots/board/hotspot.c`.
- A 250 Hz GPTimer ISR on CPU0 records:
  - the interrupted PC plus up to 15 return addresses;
  - CCOUNT deltas;
  - two Xtensa performance counters over the 3,989 µs sample period, rotating through 8 configurations every 900 samples;
  - owner heap allocation counts from heap hooks.
- Run 1 (`classes_tools/run1.log`): about 9k case samples. Its counters read zero, so I used it for stacks and allocation counts only.
- Run 2 (`classes_tools/run2.log`, 250 s, about 9k case samples): working counters.
- Both runs use the same symbol table (`classes_tools/run2_nm.txt`; the ELF is copied to `classes_tools/fw-hs-run2.elf`).
- A sample belongs to a case when its stack contains `uvm_aot_fn_{15,16,17,18,29}_{fast,strict}`. Inclusive shares count only frames between the leaf and that case function.
- Decoders: `classes_tools/hs.mjs`, `cat.mjs`, `inner.mjs`, `iram.mjs` and `rom.mjs`.

Caveats:
- **Different build.** The profiling build adds heap-trace hooks and a USB console, so its code layout differs from the baseline. Case timings in it (83 rounds):

  | Case | Profile build | Baseline | Change |
  |---|---|---|---|
  | method-call | 736.4 µs | 696.5 µs | +6% |
  | class-field-read | 174.3 µs | 155.3 µs | +12% |
  | class-field-write | 152.5 µs | 138.1 µs | +10% |
  | object-field-read | 33.7 µs | 34.4 µs | -2% |
  | class-allocation | 6962 µs | 6943 µs | +0.3% |
  | closure-call | 215.0 µs | 135.4 µs | +59% |

- **Allocator attribution.** Heap critical sections mask interrupts, so samples due inside malloc/free are taken at the critical-section exit (`vPortExitCritical` and a ROM routine). Allocator self-time therefore piles up there. Inclusive stacks still attribute it to the allocator, and the categories below use inclusive stacks.
- **Stall counters.** On the ESP32-S3 the LX7 core has no core-local I-cache; the flash cache sits outside the core.
  - `I_STALL_BUSY` ("Instruction RAM/ROM busy") is therefore the fetch stall while the external cache refills from flash. `I_STALL_CACHE_MISS` reads 0.
  - Cache hits cost nothing visible: object-field-read shows 2.3% busy stalls.
  - The claim that busy stalls are flash refills is an inference from that contrast, not a vendor statement.

## 2. Measured per-op profile (run 2 counters; per-op = per-cycle rate × profile-build µs × 240)

| | method-call | class-field-read | class-field-write | object-field-read | class-allocation |
|---|---|---|---|---|---|
| µs/op (profile build) | 736.4 | 174.3 | 152.5 | 33.7 | 6962 |
| cycles/op | 176.7k | 41.8k | 36.6k | 8.1k | 1,671k |
| instructions/op (IPC) | 31.0k (0.18) | 13.9k (0.33) | 14.6k (0.40) | 5.0k (0.62) | 516k (0.31) |
| instruction-fetch stall | 73.0%, 538 µs | 47.0%, 82 µs | 37.6%, 57 µs | 4.3%, 1.4 µs | 52.8%, 3,672 µs |
| data stall | 11.1%, 82 µs | 8.4%, 15 µs | 8.7%, 13 µs | 0.4%, 0.1 µs | 9.1%, 634 µs |
| execution, rest (difference) | about 116 µs | about 77 µs | about 82 µs | about 32 µs | about 2.66 ms |
| call instructions/op | 1,113 | 544 | 575 | 209 | 16.7k |
| window exceptions/op | 247 | 142 | 143 | 58 | 3.7k |
| loads / stores per op | 7.1k / 3.4k | 3.3k / 1.6k | 3.4k / 1.6k | 1.2k / 0.5k | 113k / 51k |
| allocations/op | 10.1 | 4.87 | 4.85 | 1.96 | 122 |
| allocator, inclusive (exclusive category) | 18.7%, 138 µs | 23.1%, 40 µs | 30.5%, 47 µs | 56.8%, 19 µs | 12.1%, 842 µs |
| µs per alloc+free pair | 13.6 | 8.3 | 9.6 | 9.8 | 6.9 |
| tick + checkpoint | 4.5%, 33 µs | 11.4%, 20 µs | 8.8%, 13 µs | 11.9%, 4 µs | 5.7%, 397 µs |
| heap storage scans | 0.4% | 0.2% | 0.8% | 0.6% | 17.0%, 1,184 µs |
| cycle collector | 1.2%, 9 µs | 0.4% | 1.0% | 2.4%, 0.8 µs | 2.3%, 160 µs |
| generic property frame (inclusive) | fn 3: 27.4%, 202 µs | fn 3: 47.9%, 83 µs | fn 6: 41.3%, 63 µs | none | fn 3: 26.9%, 1.87 ms; fn 6: 4.1%, 285 µs |

Notes on the table:
- The allocation counts match the static counts in §4 within 3%.
- The allocator code (malloc, free, TLSF) is in IRAM. Allocator time is therefore real work plus heap locking, not flash stalls.
- Estimated flash line fills per op use about 260 CPU cycles per 32-byte line (est.). With QIO at 80 MHz, one fill is about 84 SPI clocks of command, address, dummy and 32 data bytes, plus controller overhead.

  | Case | Line fills per op (est.) | Code fetched per op (est.) |
  |---|---|---|
  | method-call | about 500 | about 16 KB |
  | class-allocation | about 3,400 | about 108 KB |
  | class-field-read | about 76 | |
  | class-field-write | about 53 | |
  | object-field-read | about 1 | |

- Window exceptions at about 30 cycles each (est.) cost about 31 µs (4%) in method-call and about 0.46 ms in class-allocation. This is secondary.
- Data stalls rise and fall with the instruction-fetch stalls: 0.4% in object-field-read, 8-11% elsewhere. My reading (inference) is that flash rodata reads wait behind the instruction refills, which share the SPI0 path. Those rodata reads include jump tables of the 14 KB `Registry::dispatch` match, the fixed-image constant pool and vtables.

## 3. Shared mechanics (static, HEAD sources)

- **Fast and strict variants.** Every compiled function has `_fast` and `_strict` variants. The wrapper calls `uvm_aot_fast_enabled` (budget == 0) and picks `_fast`.
  - The fast variant keeps scalars in native allocas with dirty flags.
  - Before an effect it calls `uvm_aot_checkpoint` and `uvm_aot_set_number` to flush, then `uvm_aot_tick` (one per effectful instruction), then the operation helper (`perform::<OPCODE>`, `runtime/src/aot.rs`).
- **`uvm_aot_tick`.** Each call (19 B wrapper plus 243 B `Machine::tick`) does the following:
  - sets the failure position;
  - two Acquire atomic loads in `ExecutionControl::failure()`;
  - a budget check and a bounds check;
  - increments the instruction metrics.
- **Property access.** Compiled property access calls `uvm_aot_try_property_scalar` or `uvm_aot_try_property_call` (`async_execution.rs:25-175`). The kernel bypasses the frame only under all of these conditions:
  - the receiver is a `Value::Object` and the key is a `Value::String`;
  - `cached_property_slot` finds an own slot, which requires `Properties::Shaped` or `Packed`, because `cached_slot` returns `None` without a cache identity;
  - the value is scalar (`scalar()` accepts Undefined, Null, Bool, Number and Primitive).

  Otherwise the kernel returns `DECLINED` (4). The generated code then calls `uvm_aot_prepare_call` (`push_frame`, `execution.rs:241`), the strict-only body `uvm_aot_fn_3` or `uvm_aot_fn_6` (465 B), and `uvm_aot_finish_call` (`execution.rs:312`).
- **`__get_property` (fn 3).** It executes 10 instructions with 10 ticks:
  1. resume_pc;
  2. move r2←r0;
  3. move r3←r1 (key String copy);
  4. value_op 18 (getter lookup; walks the prototype chain, with an Rc clone and `try_borrow` per level);
  5. const undefined;
  6. eq;
  7. condition;
  8. move r7←r0;
  9. move r8←r1 (key String copy);
  10. value_op 1 (get; walks the chain again);

  then return.

  `__set_property` (fn 6) is analogous: value_op 19 (setter lookup), then value_op 2 through `existing_data_store`, with 3 key copies.
- **Strings are copied, not shared.** `Value::String(String)`: every `CONST` of a string, every `MOVE` of a string, and every argument copy in `push_frame` mallocs and copies; every drop frees.
- **Frame vectors.** Register vectors (24-byte `Option<Value>`) are reused only for 11..=16 registers (`lib.rs:107-108`, 2 spare vectors). fn 3 and fn 6 fall in that range, so they allocate no frame vector. `call_values` always allocates `vec![None; target.registers]` (`async_execution.rs:392`).
- **Aligned allocations.** Rust std on xtensa-espidf has `MIN_ALIGN = 4` (`library/std/src/sys/alloc/mod.rs` in the esp toolchain). ESP-IDF TLSF also aligns to 4 (`ALIGN_SIZE_LOG2 = 2`).
  - Every allocation of an 8-aligned type goes through `posix_memalign → heap_caps_aligned_alloc`. `Value` holds an `f64`, so this covers register vectors, argument vectors and cells (measured: `posix_memalign` is 3.6% of method-call).
  - Growing such a `Vec` uses `realloc_fallback`: allocate, copy, free.
- **Collector check.** `collect_cycles_if_needed` runs on opcodes 35..=59 and in the property bridges. A full collection runs once at least 64 allocations have happened since the last attempt (`gc.rs:13, 526`).

## 4. Per-case traces

### 4.1 object-field-read (contrast; 34.4 µs)

- **Source:** `const target = holder; ... sum += target.count`. `holder` is an object literal without a prototype, so `shapes.empty()` gives it a Shaped layout.
- **Per iteration, fn_18_fast (static, 14 helper calls):**
  - checkpoint;
  - set_number ×3 (r7, r11, r15);
  - tick ×5;
  - move r4←r5 (Rc increment);
  - const r16←"count" (**String malloc**);
  - move r17←r4;
  - move r18←r16 (**String malloc**);
  - `try_property_scalar(fn 3, dest 19, window 17..18, tag 11)`, which hits.
- **Inside the bridge (`property_call`, static):**
  - `retained_storage_bound` twice (cached);
  - `cached_property_slot`: 16-entry cache, index `(fn·31 ^ pc) & 15`;
  - `collect_cycles_if_needed`;
  - `control.failure()`;
  - a native scalar return. No frame and no copy beyond the caller's 2 string copies.
- **Measured:** 5.0k instructions, 1.96 allocations per op, allocator 57% (19 µs; about 9.8 µs per pair), tick and checkpoint 12% (4 µs), fetch stalls 4%.
- **Conclusion:** this is what a cached own-slot read costs in this runtime. About 60% of it is the two key-string copies.

### 4.2 class-field-read (155.3 µs; 174.3 in the profile build)

- **Source:** `target.x`, where `target` is a `Point` (`new Point(...)` gives it a prototype, so it is a Dictionary).
- **Per iteration, static.** The IR is identical to fn 18 except for constant 48 `"x"`.
  - `try_property_scalar` declines: `cached_slot` returns None because the instance is a Dictionary.
  - The generic path then runs:

    | Step | Helper calls | String copies |
    |---|---|---|
    | `prepare_call` (push_frame with a spare vector) | | 1 key copy |
    | fn 3 | 10 ticks + 10 operations | 2 |
    | `finish_call` | | |
    | `try_get_number` reload | | |
    | Loop prefix | 14 | 2 (const and move) |
    | **Total** | **about 38** | **5** |
- **Measured:**
  - 13.9k instructions (2.8x object-field-read);
  - 4.87 allocations per op;
  - fn 3 inclusive 48% (83 µs), of which `value_op` is 29% (51 µs: 2 prototype-chain walks);
  - prepare_call 12% (21 µs), finish_call 14% (25 µs), move 11%, const 9%;
  - allocator 23% (40 µs), tick and checkpoint 11% (20 µs);
  - fetch stall 47% (82 µs).
- **Reconciliation.** Execution time is 77 µs, against 32 µs in object-field-read: 2.4x more work. On top of that, the extra helper set (prepare_call 1,023 B, finish_call 570 B, fn 3 465 B, value_op 1,510 B, `Registry::dispatch` 14,320 B with scattered touched lines, `values::get` 1,556 B, the property walk) pushes the loop's working set past 16 KB. That adds 82 + 15 µs of stalls.
  - 77 + 97 = 174 µs in the profile build.
  - The baseline layout is about 19 µs luckier.

### 4.3 class-field-write (138.1 µs; 152.5 in the profile build)

- **Source:** `target.y = i`.
- **Per iteration, static (about 42 helper calls, 5 String copies):**
  - checkpoint ×3, set_number ×4, tick ×5, move ×3;
  - const "y";
  - `try_property_call(fn 6, dest 4, window 17..19)`, which declines because the receiver is a Dictionary;
  - prepare_call;
  - fn 6: move, move (String), value_op 19, const, eq, condition, move, move (String), move, value_op 2 (`existing_data_store`), return, with 11 ticks;
  - finish_call.
- **Measured:** 14.6k instructions, 4.85 allocations, fn 6 41% (63 µs), allocator 31% (47 µs), move 18%, prepare_call 15%, finish_call 13%, fetch stall 38% (57 µs).

### 4.4 method-call (696.5 µs; 736.4 in the profile build)

- **Source:** `target.twice(i)` on a `Scaler`. `twice(value) { return value * 2; }` uses neither `this` nor any capture.
- **Caller, fn_15_fast, per iteration (static; about 25 helper calls before the lookup frame and the call):**
  - checkpoint ×3, set_number ×3 (r11, r18, r20), tick ×10, move ×6;
  - const "twice" (String);
  - `try_property_call(fn 3, 15, window 16..17)` declines for two reasons: the receiver is a Dictionary, and the value is a Callable, not a scalar;
  - prepare_call + fn 3 + finish_call. The method lives on the prototype, so both value ops walk one more level, and value_op 1 clones the Callable Rc;
  - `invoke_method(21, 15, window 19..20)`;
  - add (r22 = r8 + r21), move.
- **The `invoke_method` chain (static):**
  1. `perform` → `async_value<56..58>`: an argument `Vec` (**alloc**), then `values[1..].to_vec()` (**alloc**, `async_execution.rs:696`).
  2. `invoke_receiver`: `try_scalar_call` is attempted only when `captures.is_empty()`, but the method captures one cell. Then `captures.clone()` (**alloc**), `push(receiver)` (**realloc**: alloc, copy, free under `MIN_ALIGN = 4`), `extend(args)` (`:487-545`).
  3. `call_values`: `vec![None; 8]` (**alloc**), a child `Machine`, an empty dependencies `Vec` (no allocation), then `run_current`, which calls `collect_cycles_if_needed` and `retained_storage_bound` (`:358-400`).
  4. Callee wrapper `uvm_aot_fn_9`: `fast_enabled`, then `fn_9_fast`: try_get_number, checkpoint ×2, tick ×2, `cell_get` (the unused class-environment capture), native fmul, set_number, return.
- **Totals:** about 58 FFI helper calls (static); 10 allocations, about 5 Strings and 5 vectors (static 10, measured 10.1).
- **Measured inclusive shares:**

  | Component | Share | Time |
  |---|---|---|
  | `invoke_method` | 41.7% | 307 µs |
  | `invoke_receiver` | 29.1% | 214 µs |
  | `call_values` | 20.7% | 152 µs |
  | argument `try_process`/collect | 6.4% | 47 µs |
  | `run_current` | 5.8% | 43 µs |
  | callee fn 9 | 4.3% | 32 µs |
  | lookup frame fn 3 | 27.4% | 202 µs |
  | prepare_call | 5.9% | 43 µs |
  | finish_call | 5.1% | 38 µs |
  | move | 5.2% | 38 µs |
  | const | 4.3% | 32 µs |
  | allocator | 18.7% | 138 µs |
  | ticks | 4.5% | 33 µs |

  Fetch stall is 73% (538 µs).
- **Reconciliation.** The work is about 116 µs of execution, which is close to the pre-profile static estimate of 190-215 µs, since that per-helper calibration itself contained some stalls. The rest is 538 µs of fetch stall plus 82 µs of data stall.
  - The per-iteration path touches the caller, the lookup frame and the whole invoke chain (`invoke_method` 1,262 B, `invoke_receiver` 1,234 B, `call_values` 2,098 B, `try_scalar_call` 1,073 B, `run_current`, the callee, `Registry::dispatch` and value ops). That is more distinct lines than 16 KB, so the cyclic LRU pattern makes nearly every touched line miss (about 500 fills, est.).
  - fn 3 costs 202 µs here against 83 µs in class-field-read, with the same helpers and one more chain level. The difference is mainly misses: everything else in the loop evicts fn 3's lines (inference).

### 4.5 class-allocation (6,943 µs)

- **Source:** `latest = new Point(i, 1, 2)`. `Point` declares `x`, `y`, `z` and assigns them in the constructor. It has no decorators.
- **Caller, fn_29 (static):**
  1. `cell_get Point`;
  2. const "prototype";
  3. a generic GP(Point, "prototype") frame. The class object is a Dictionary, because value_op 26 `put`s a non-plain `prototype`;
  4. value_op 0 (`new_object(proto)`: `room()` retains 4 Weak lists, then `check_growth`, which is a **full heap scan**);
  5. value_op 27;
  6. value_op 5 (empty argument array: `room` plus a scan);
  7. 3 × (checkpoint, set_number, tick, value_op 6 push: a scan each);
  8. `invoke(16, 5, window 28..29)` with `(this, argsArray)`.
- **Constructor fn 7 (static; `compiler/classes.mjs:301, 332-344, 400-405, 412-450`):**
  - The decorator-capable lowering reads environment metadata: `instanceExtras`, `key0..2`, `init0..2`, `extra0..2`.
  - It runs `runInitializers` over empty arrays (`.length` reads).
  - It defines each field with value_op 24 (defineProperty, 6 arguments → `put` → scan).
  - It reads `args[0..2]` through `__get_property` and sets `this.x/y/z` through `__set_property`.
- **Strict entry at pc 30 (static).** In `fn_7_fast`, pc 30 is `try_property_scalar(3, r21, ..., tag 11)` for `def["init0"]`.
  - That read returns an Array, so the number reload fails and `enter_strict(31)` runs on every construction.
  - r21 is later reused for `args[1]`, a number. The likely cause is the register shared between a list and a number, which gives a wrong scalar speculation (inference; check against the phase-2 guard-rule change).
  - The executed path is fast pcs 0-14 and 22-30, then about 142 strict instructions, each with a tick and a helper call.
  - The profile confirms it: 70.7% of samples are inside `uvm_aot_fn_7_strict` and 0.3% in fast-only code.
- **Per `new` (static):**

  | Item | Count |
  |---|---|
  | Generic property frames | 24 (21 GP including the outer `prototype` read; 3 SP on a Dictionary `this`, pcs 207, 213, 219) |
  | defineProperty calls | 3 (pcs 57, 112, 167) |
  | Light helper calls | about 920 |
  | String copies | about 114 |
  | Vec/Rc allocations | about 12, including the caller frame vector of 61 registers (1,464 B) |
  | Full value-heap scans (`check_growth`) | 8 (new_object, new_array, 3 push, 3 put) |
  | Async cell/closure scans (`non_value_storage_bytes`) | 8 |
  | Cycle collections | one per 32 iterations (2 allocations per iteration, interval 64) |
- **Measured:**

  | Component | Share | Time |
  |---|---|---|
  | `fn_7_strict` | 70.7% | 4.92 ms |
  | value_op | 46.2% | 3.2 ms |
  | GP frames | 26.9% | 1.87 ms (about 89 µs per frame) |
  | storage scans (exclusive) | 17.0% | 1.18 ms |
  | — `check_growth` | 12.8% | 891 µs |
  | — `non_value_storage_bytes` | 3.8% | 265 µs |
  | `Registry::put` | 7.0% | 0.49 ms |
  | allocator (122 pairs, about 6.9 µs each) | 12.1% | 842 µs |
  | ticks | 5.7% | 397 µs |
  | SP frames | 4.1% | 285 µs |
  | cycle collector | 2.3% | 160 µs |
  | fetch stall | 52.8% | 3.67 ms |
  | data stall | 9.1% | 634 µs |

  Totals: 516k instructions and 16.7k call instructions per `new`.
- **Reconciliation.**
  - The static work estimate without cache effects was 2.0-3.4 ms; the measured execution is about 2.66 ms.
  - The earlier static guess for the scans (about 330 µs) was too low. Each scan costs about 150 µs (measured), because it walks every live object property and array item: about 600 entries here, from the benchmark's 256-element arrays.
  - The strict body (9.4 KB) streams through the cache once per `new` and evicts the helpers it calls about 920 times. That explains about 3,400 line fills (est.).
- **Heap growth makes this worse.** Scan cost is O(live heap) per container allocation, push or define. An application with a larger heap pays proportionally more per allocation (static). The JSON path already avoids this with `json_storage_bound` (`values.rs:611-640`).

## 5. The two ratios

| | object-field-read | class-field-read | Ratio |
|---|---|---|---|
| µs/op (profile build) | 33.7 | 174.3 | 5.2 (4.5 at baseline) |
| instructions | 5.0k | 13.9k | 2.8 |
| allocations | 1.96 | 4.87 | 2.5 |
| execution µs | 32 | 77 | 2.4 |
| fetch + data stall µs | 1.5 | 97 | about 65 |

The extra work comes from the Dictionary decline, which makes a full bytecode frame do the same lookup. The extra stalls come from that frame's code no longer fitting in the cache together with the loop.

| | direct-call | method-call |
|---|---|---|
| µs/op | 0.488 | 696.5 |
| what runs | inlined scalar kernel (native soft-float multiply) | lookup frame + 4-level invoke chain + child Machine + callee wrapper and body |
| cycles | about 117 | about 177k (31k instructions, 129k fetch stall, 20k data stall) |
| allocations | 0 | 10 |

- The 1,430x is about 270x more instructions times about 5.7x from stalls.
- Even with zero stalls, method-call would be about 116 µs (est. from the counters), about 240x direct-call. Removing stalls alone is therefore not enough. The lookup frame and the invoke chain have to go as well (F2, F4, and F6b below).

## 6. Hypotheses refuted or minor

- **PSRAM placement of frames and objects: refuted for this firmware.** `CONFIG_SPIRAM_MALLOC_ALWAYSINTERNAL=16384` (`platforms/esp32s3/sdkconfig.defaults:13`), not 256. Only the network defaults use 256, and the threading defaults use 0. Allocations below 16 KB and the main task stack are internal.
- **Atomics emulation: minor.** `failure()` is two `l8ui` + `memw`. The `__atomic_load_1` leaves are about 1-3% of samples.
- **Locks: only the heap critical sections.** They are part of the allocator share.
- **Software double arithmetic: minor.** About 0.5 µs per op.
- **Window overflow and underflow: secondary.** About 4% of method-call and about 7% of class-allocation (est. cycles per exception).
- **Cycle collector: minor here.** 1-2.4% of these cases (measured).
- **`retained_storage_bound`: cached in these loops.** It recomputes only external bytes. It is about 0.8% leaf share.
- **Per-instruction ticks: real but small in these cases.** Measured tick and checkpoint shares (phase 2's batched polls can remove at most these):

  | Case | Share | Time |
  |---|---|---|
  | method-call | 4.5% | 33 µs |
  | class-field-read | 11.4% | 20 µs |
  | class-field-write | 8.8% | 13 µs |
  | object-field-read | 11.9% | 4 µs |
  | class-allocation | 5.7% | 0.4 ms |

  The tick helpers are tiny (262 B), so removing them barely shrinks the cache footprint.
- **Aligned allocation path: small.** `posix_memalign` costs about 5 µs per aligned allocation against about 4 µs on the plain path (measured inclusive shares, est. split).

## 7. Fixes without a package-format change (UVM37 unchanged; gains are est.)

Order: largest gain per unit of risk first. Several overlap with Stage 0 of the typed-lowering design in [typed-lowering-design.md](typed-lowering-design.md). That overlap is noted, so nothing is planned twice.

**F1. Own-slot kernel hits for class instances (runtime only).** Two options:
- **(a)** `new_object` with a prototype starts from `shapes.empty()`, so instance fields declared with plain flags are appended as shapes. The prototype does not affect own-slot validity: own data shadows the chain, and `__get_property` op 18 finds the own data property first.
- **(b)** Less invasive: `property_call` accepts small `Dictionary` receivers (for example 8 or fewer properties). It finds the own key linearly and requires a plain data property; for SET it also requires writable, mirroring `existing_data_store`.

Gains (est.):
- class-field-read 155 → 35-40 µs, and class-field-write 138 → 35-45 µs. The basis is the measured object-field-read: the same IR with a kernel hit, 34 µs.
- It also removes the constructor's 3 SP frames (285 µs measured).

Risks:
- With (a), more distinct shapes; `MAX_SHAPES` is 512 and falls back to a dictionary.
- Interpreter-visible enumeration order must stay identical. Shaped objects already preserve insertion order.

Tests: `runtime/src/aot_property_tests.rs` (class instance hit; accessor on the prototype with an own data shadow; a frozen instance declines), plus the class suites.

**F2. Frame-free lookups for prototype methods, non-scalar values and arrays (runtime only).** Extend the GET kernel in three ways:
- **(i)** Return non-scalar values (Callable, Object, Array by Rc clone; String counted against `key_copies`/peak like today).
- **(ii)** Walk the prototype chain up to the existing depth: the receiver has no own key, then a plain data property on a prototype. Decline on accessors, symbols and exotic objects. An optional inline cache keys on (receiver shape or dictionary, prototype pointer).
- **(iii)** Handle Array receivers for `"length"` and in-range integer keys.

Gains (est.):
- method-call loses its lookup frame: 202 µs measured, plus prepare/finish (81 µs) and one string copy, so about 200-300 µs including stall relief.
- class-allocation loses most of its 21 GP frames. They read metadata (Arrays and Strings from plain environment objects), `args[i]` and `.length`. At about 89 µs each, a reachable saving of about 1.5-1.8 ms.

Parity: the kernel must reproduce op 18 (getter lookup) and op 1 exactly, then fall back on anything unusual.

**F3. Shared strings (runtime only; the design's S0.4).** `Value::String` as a counted immutable string, with constants borrowed. Even an interim `Rc<str>` stops `CONST`, `MOVE` and argument copies from allocating. Removes (est.):

| Case | Allocations removed | Time saved (from measured allocator shares) |
|---|---|---|
| object-field-read | 2 | about 19 µs, leaving about 14 µs |
| class-field-read | 5 | about 40 µs |
| class-field-write | 5 | about 45 µs |
| method-call | 5 of 10 | about 60-70 µs |
| class-allocation | about 110 of 122 | about 750 µs |

**F4. Lean invoke path (runtime only; overlaps the design's S0.5 frame arena).** For `Callable::Function`, build the callee register vector once, directly from the caller window: captures, then receiver, then arguments.
- Drop the argument `Vec`, `to_vec`, `captures.clone()` and the `push` realloc.
- Take frame vectors from a spare pool for all sizes, or from an arena.
- Skip the child `Machine` setup where the callee is a synchronous AOT function.

Gain: about 4-5 of 10 allocations per method call (about 55-70 µs at the measured 13.6 µs per pair) plus part of the 214 µs `invoke_receiver` cost (est.).

**F5. Incremental storage accounting (runtime only).**
- `check_growth` should use the maintained `storage_bound`, exactly as the JSON path does with `json_storage_bound`. Run the exact `scan_storage_bytes` only when `bound + other + additional` reaches the 3/4 pressure threshold or the quota, so GC requests and quota traps stay exact.
- Likewise `non_value_storage_bytes` should use the scheduler's cached `storage_bound`, not `Scheduler::storage_bytes`.

Gain: about 1.1-1.2 ms per `new` (17% measured, plus the scan code's cache footprint, est.). It also helps `array-push-pop` and every allocation-heavy application, whose cost currently grows with heap size.

Check: tests that count `storage_scans` (`#[cfg(test)]` counter in `values.rs:519-524`) and the GC pressure tests.

**F6. Keep the constructor and methods on fast paths (AOT and compiler; no format change).**
- **(a)** Stop the wrong scalar speculation at fn 7 pc 30. Do not speculate a scalar result for a GET whose destination register also holds non-scalar values, or keep such registers unshared in `compiler/registers.mjs`.
  - Gain: the remaining constructor runs fast-path code instead of about 142 strict instructions with ticks; roughly 10-20% of class-allocation (est.).
  - Coordinate with phase 2's guard-rule fix; it may already cover this.
- **(b)** Methods should capture the class environment cell only when they reference the class binding, `super` or private names. `twice` needs none.
  - With no captures, `invoke_receiver` already tries `try_scalar_call`. If the scalar-kernel analysis also accepts `receives_this` functions that never read `this`, by skipping the receiver slot, method-call's invoke falls to a frame-free kernel call.
  - Gain: method-call → lookup cost + about 10-30 µs (est.). This only helps such methods; methods that read `this` still need F4.

**F7. Decorator-free class lowering (compiler only, same opcodes and format version).** For classes with no decorators, emit no definition-environment metadata, no initializer arrays and no `runInitializers` loops, and pass constructor arguments as ordinary parameters instead of an `args` array.
- For `Point` the constructor becomes 3 field definitions plus 3 stores. That removes about 130-160 of about 170 executed instructions, about 21 of 24 property frames, the argument array and 3 pushes. With F5 it also removes about 5 of 8 heap scans.
- Gain: class-allocation 6.9 ms → about 0.8-1.5 ms alone; about 0.3-0.8 ms together with F1, F3 and F5 (est.).
- The typed-lowering design measured the same scaffolding in the voice assistant: 317,671 B of definition functions and 555 of 1,379 property-helper calls. F7 also shrinks flash.

**F8. Code placement and cache configuration (build only).** These target the measured 38-73% fetch-stall share.
- **(a) IRAM placement of the hot runtime helpers.** On espidf use `#[cfg_attr(target_os = "espidf", link_section = ".iram1.uvm_hot")]`; the IDF linker collects `.iram1.*`.
  - Measured leaf ranking over all 5 cases (`classes_tools/iram.mjs`): the top 40 flash functions, 41 KB, cover 82% of flash-resident samples; 53 KB covers 95%.
  - The 14 KB `Registry::dispatch` is the largest item. Splitting its hot arms (ops 0, 1, 2, 5, 6, 18, 19, 24, 27) into small functions would cut the IRAM need to about 20-30 KB.
  - Cost: the same amount of internal RAM. The memory note ranks RAM second to performance, so check RAM headroom for GUI and network firmware first.
  - Gain: most of the stall share on the covered helpers. For example, method-call 736 → about 250-350 µs before F1-F7 (est.).
- **(b) `CONFIG_ESP32S3_INSTRUCTION_CACHE_32KB`.** Costs 16 KB of internal SRAM. Each case's working set is a little over 16 KB (method-call about 16-20 KB, est.), so this may remove most stalls in field reads, field writes and method calls. class-allocation (about 108 KB fetched per op) improves only partly.
  - A/B test it together with the 64-byte line option.
- **(c) Flash at 120 MHz** if the module's flash chip supports it (unknown): about 30% fewer stall cycles (est.).
- **(d) Rust `opt-level`.** Keep "s" unless an A/B shows a gain. Larger code raises the miss rate.

**F9. (Low priority) Allocation alignment and Value size (runtime).** A 4-aligned `Value` (f64 stored as two u32 words) would:
- shrink `Value` from 24 to 16 bytes (est., from the 12-byte String payload);
- move register and argument vectors onto the plain malloc path (no `posix_memalign`, real `realloc`);
- cut frame and array RAM by about a third.

It is a large mechanical change with about 1-2 µs per aligned allocation to gain (est.).

**Projected per case (est.; combinations overlap):**

| Case | Today | F1/F2 | + F3 + F4 + F5 + F6 + F7 | + F8 |
|---|---|---|---|---|
| class-field-read | 155 µs | 35-40 µs | about 15-20 µs | about 12-18 µs |
| class-field-write | 138 µs | 35-45 µs | about 15-25 µs | about 12-20 µs |
| method-call | 696 µs | 400-500 µs | about 100-200 µs (about 30-60 µs with F6b) | about 50-120 µs |
| class-allocation | 6,943 µs | 4.5-5 ms | about 0.3-0.8 ms | about 0.2-0.6 ms |

Under the typed-lowering design, S2a/S3a later replaces all of this with direct field loads and calls. These fixes are the format-neutral path until then.

## 8. Verification experiments

1. **I-cache A/B.**
   - Build the same benchmark with `CONFIG_ESP32S3_INSTRUCTION_CACHE_32KB` and compare all `BENCH` lines.
   - Repeat the counter profile (`hotspot.c` configurations 0-2) and check that the fetch-stall share falls.
2. **IRAM pilot.**
   - Place the 10 hottest small helpers in IRAM: `assign`, `uvm_aot_prepare_call`, `uvm_aot_finish_call`, `uvm_aot_value_op`, `tick`, `property_call`, `uvm_aot_checkpoint`, `uvm_aot_move`, `uvm_aot_const` and `values::get`, about 6 KB in total.
   - Measure class-field-read/write and method-call. The expected result is a stall reduction proportional to their leaf share (est.).
3. **Layout sensitivity.**
   - Add 1-4 KB of unused IRAM code or reorder the link and rerun the benchmark.
   - If closure-call and class-field-read move by more than 5%, the ±3% bench gate needs either the F8 fixes or a layout-pinned bench build.
4. **F1 prototype.**
   - Dictionary-receiver kernel (option b) on desktop first: `npm run test:aot` with `UVM_REQUIRE_LLVM=1`, then the board.
   - Expected: class-field-read within 10% of object-field-read.
5. **F5.**
   - Add a counter test: no `scan_storage_bytes` per `new` below the pressure threshold.
   - Board: class-allocation drops by about 1.1 ms; array-push-pop also improves.
6. **F7.**
   - Compare the emitted bytecode of an undecorated class: the instruction count per `new` should fall from about 170 to about 15.
   - Check behavior parity in the class and decorator suites.
7. **Counter sanity.**
   - Configuration 3's `I_STALL_CACHE_MISS` reads 0, consistent with no core-local I-cache.
   - To attribute stalls per function rather than per period, sample counter overflow (PM interrupt) instead of the timer.

## 9. Files and artifacts

- **Report:** this file, [classes.md](classes.md).
- **Tools and data:** scratch folder `hotspots/classes_tools/`; scripts and small text outputs copied to [board-evidence/classes-tools/](board-evidence/classes-tools/) (ELF, logs and symbol dumps not preserved).
  - `hs.mjs`, `cat.mjs`, `inner.mjs`, `iram.mjs`, `rom.mjs`;
  - `run1.log`, `run2.log` (snapshots of the other agent's captures);
  - `run2_nm.txt`, `fw-hs-run2.elf`;
  - `cat-run2.txt`, `inner-run1.txt`, `inner-run2.txt`, `rom_syms.txt`.
- **Static analysis helpers:** `consts.mjs`, `ops.mjs`, `loop.mjs`, `pcs.mjs`, `nm_sizes.txt`, and the `head_*.rs` HEAD snapshots in the same `hotspots` directory.
- **Main-checkout sources referenced (read-only, HEAD):**
  - `runtime/src/values.rs` (200, 307, 519-640, 642, 671-681, 740);
  - `runtime/src/object_shapes.rs` (262, 303, 441, 524, 536);
  - `runtime/src/async_execution.rs` (25-175, 213-253, 358-400, 487-545, 696);
  - `runtime/src/execution.rs` (165, 241-347, 354-357, 569);
  - `runtime/src/lib.rs` (107-108, 2645-2704);
  - `runtime/src/gc.rs` (13, 526);
  - `compiler/classes.mjs` (301-450);
  - `platforms/esp32s3/sdkconfig.defaults:13`.
