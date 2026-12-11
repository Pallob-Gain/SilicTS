<!-- SilicTS planning document. Project license not selected. -->

> Provenance: copied on 2026-12-11 from the session scratchpad file `typed-lowering/typed-lowering-design.md`, which is temporary. The content is unchanged except that scratch paths were rewritten to the copies in `docs/plans/design/`, or marked "evidence not preserved", and one bracketed provenance note was added in §0.1. Read it with the corrections listed in [roadmap.md](../roadmap.md) item 5 ("Superseded design items") and 6.3. This is the approved final design (stages S0.x, P, S1a-S1c, S2a-S2d, S3a/S3b, S4, S5). Line numbers in it refer to the tree of 2026-12-11 before phases 2 and 3a and may have drifted.

# SilicTS typed lowering: final design (UVM38 `UVMc`, AOT ABI v9)

Status: design document, 2026-12-11. Read-only study; nothing is implemented. This document supersedes the three competing proposals `proposal-records.md`, `proposal-structs.md` and `proposal-hybrid.md` (not copied; summarized in [roadmap.md](../roadmap.md#why-this-design-was-chosen)).

Labels:
- **(measured)**: board measurements of 2026-12-10 (ES3C28P, AOT firmware, no profiler), or the size, RAM, guard, rule and JSON reports, copied as Markdown into [evidence/](evidence/).
- **(est.)**: an estimate. The board bench must confirm it before anyone claims it.

Line numbers refer to the working tree on 2026-12-11. Other agents are editing `runtime/src`, `aot/src` and `docs` for the stripped fixed image (SFXI), so some anchors may drift by a few lines.

---

## 0. Basis, decisions and what changed

### 0.1 Basis

The hybrid proposal won under both judges' weightings (8.25 against 7.46 and 7.11; 114 against 104 and 98). This design starts from it and grafts in:

- **From records (A):**
  - interpreter and native code share one storage, so parity holds by construction;
  - the Stage 0 list (constant `fast_enabled`, shared strings, frame arena, control word, the ADD/EQ fix);
  - per-layout reference bitmaps and constant quota charges;
  - borrowed buffer operands;
  - the layout-id debug assertion.
- **From structs (B):**
  - immortal flash strings with precomputed length, UTF-16 units and hash;
  - logical sizes that do not depend on the target, and ACYCLIC flags;
  - a separate enumeration-order table;
  - typed async frames;
  - the i686 test leg;
  - a static call-depth proof;
  - borrowed (+0) parameters;
  - the decorated-class lowering with RAM vtables;
  - generated statics.

It fixes every weakness the judges found (§0.2).

The settled decisions in the brief are taken as given:

> [Provenance note added by the handoff documentation on 2026-12-11; not part of the original design text.] "The brief" mixed two sources. The user approved typed lowering at 01:45 (fixed layouts, direct calls, unboxed values, flash strings, C++-speed arrays) and gave the cast, smart-downcast, `!`/`?.` (with zero overhead for proven presence), indexing and typed-JSON rules in the overnight plan; the 12-rule set is the strict-typing study's synthesis of those requirements. Lost narrowing as a compile error, checked typed-register mode by default, desktop-only budgets and monomorphization by representation (and `a[a.length] = v` appending) were decided by the lead agent at 01:55 under the user's priorities, and were not stated individually by the user; "polls only where needed" came from the same 01:55 list and was superseded by phase 2's checkpoints. See [status/overnight-report.md](../status/overnight-report.md) and the README.

- the sound rule set 1-12, with smart downcasts and Rust-like Option/panic;
- zero overhead for proven presence;
- fixed layouts, direct calls, unboxed scalars, flash strings and C++-speed arrays;
- lost narrowing is a compile error;
- checked typed-register mode is on by default in the simulator and headless runtime;
- budgets exist only in the interpreter and desktop AOT;
- generics are monomorphized by representation;
- polls only where needed;
- the simulator keeps interpreting `.uvm`.

### 0.2 Judges' findings and how this design resolves them

| Finding (proposal) | Resolution here |
|---|---|
| Interpreter heap described two ways (hybrid §2 vs §7.2) | **One memory model** (§5). The interpreter and native code allocate, read and free the same typed-heap objects through `runtime/src/typed/heap.rs`. `Value::Heap(ObjRef)` holds a counted thin pointer. Interpreter field access uses the same descriptor offsets. There is no "Rc without offsets" mode. |
| Interpreter `Str::{Static, Rc}` vs native `StrHeader` (hybrid) | **One header-based `Str`** (§5.2) is used by `Value::String`, by struct fields and by native code. Constants are immortal records: in flash for fixed firmware, in one per-package block on desktop. |
| How struct fields hold runtime objects, `Bytes`, `Dyn` (hybrid) | **Two reference classes** (§4.2). *Native refs* (Str, struct/class/interface, List, Closure, Cell) are 4-byte header pointers. *Runtime refs* (Bytes, Promise, Map, Set, Dict, iterators, generators, RegExp, Date, BigInt, handles, Frozen, Dyn) are Rust `Value`s in runtime-owned slots (frame arena, inline struct slot, list element) and are reached only through helpers. Bytes get inline `(ptr, len)` spans. |
| Lifetime and quota parity once native code releases at last use (hybrid S3, structs) | **Rule L** (§5.8). A reference is released at its kill point, computed once by the shared verifier from bytecode liveness. Argument references live until the call instruction completes. The interpreter applies the same kill tables, so free points, quota traps and collections match exactly. Before S3a, references stay in shared frame slots, which gives parity by construction. |
| S0 field-read estimate too optimistic (hybrid: 37 → 5-15 µs) | Recalibrated. S0 removes only the caller's key `CONST` clone (the bridge reads the key by reference, `async_execution.rs:56-60`); the bridge's own work remains (two `retained_storage_bound`, the inline cache, GC and control checks, a quota-checked assign). Estimate after S0: **25-32 µs** (est.). Field reads drop to nanoseconds only in S2a. |
| "Every compile selects UVM38" changes version-selection sentences (hybrid) | Every sentence that changes is listed in §11. |
| More than 8 generic instances, or a decorator, silently falls back to Dyn (hybrid) | **No silent cliffs.** More than 16 representation instances is a compile error that lists them. Decorated classes keep typed layouts, with RAM vtables written at definition time (§6.3). |
| UNBOX tag compares in firmware at Dyn boundaries (hybrid) | UNBOX appears only where the program has `unknown` (catch values, rejection reasons, JSON values) or, temporarily in S1c, at untyped legacy heap reads. A dominating `TAG_TEST` makes it free. The temporary sites disappear in S2a, S2c and S4. |
| Field order contradiction (records) | Physical layout and enumeration order are separate (§5.3). Literal sites keep their written key order on a shared physical layout. |
| Raw `RefCell::as_ptr` aliasing (records) | Typed-heap bodies are not in `RefCell`. Rust touches them only through raw-pointer helpers that never hold a reference across a return to native code or a callback (§5.1). |
| Value-size quota divergence, 32-bit vs 64-bit (records; existing `values.rs:32`) | UVM38 charges logical 32-bit sizes on every host (§5.9). The legacy `VALUE_BYTES` is pinned for UVM≤37 packages. |
| Second runtime with duplicated semantics (structs) | Non-inlined semantics live in one runtime function called by both executors. Only loads, stores, indexing, scalar arithmetic and tag tests are inlined, and each is specified with test vectors (§8). |
| All-or-nothing coverage gate (structs) | Removed. `Dyn` and runtime refs are first-class, so every stage ships for every app. |
| `-0` in `i32` lowering of `number` (structs) | The range analysis tracks a may-be-negative-zero bit (§7.8). |
| A static depth proof can reject valid programs (structs) | It never rejects. Functions that might exceed the limit keep an exact counter (§7.10). |
| Panic leaks until a wholesale heap free (structs) | Panics reuse the per-function cleanup ladder that thrown exceptions already need, so nothing leaks (§5.10). |

### 0.3 Priority note

The brief ranks performance first, then flash, then RAM. The user's recorded memory note (`optimization-priorities.md`, user quotes of 2026-12-07 and 2026-12-11) ranks performance first, then RAM, then flash.

Every choice below is driven by performance first. Only two knobs trade flash against RAM: the per-owner internal-RAM budget for small objects, and a 32 KB instruction-cache trial. Both are deferred to S5 and decided by board measurement. This is open decision 1 (§14).

---

## 1. Summary

1. **UVM38 bytecode is a verified typed IR with the same shape as today.**
   - Instructions stay `[op u8, a u8, b u16, c u32]`, and registers, pcs, handler tables and source maps are unchanged.
   - Every register has one representation (rep) for the whole function.
   - A type section adds signatures, layouts, class and interface tables, decode schemas and string-switch tables.
   - 24 new opcodes (65-88) carry field access, virtual and interface calls, dense sequences, panics, Option and union tests, and checked unbox.
   - Existing opcodes keep their meaning, with typing rules attached.
   - Every new package is UVM38. UVM1-37 packages keep their exact semantics in the interpreter and the AOT ABI v8 emitter.
2. **Trust chain.**
   - The compiler enforces the sound SilicTS rules: no `any`, `as` only as an upcast or a whole-program-proven downcast, nominal classes, and the rest of the rule set.
   - The build host verifies the typed IR independently, like a Wasm or JVM verifier. The safe loaders run the same verifier.
   - The simulator and headless runtime run in checked typed-register mode by default.
   - Fixed firmware compiles one guard-free native body per function.
3. **One memory model.**
   - Native refs (strings, structs, lists, closures, cells) are 4-byte pointers to objects with an 8-byte header (`rc`, `cls`, `flags`). The interpreter (`Value::Heap`, `Value::String`) and native code share them.
   - Runtime refs (Bytes, Promise, Map, handles, Frozen, Dyn and others) stay Rust `Value`s in runtime-owned slots.
   - Releases happen at verifier-computed kill points in both executors (Rule L), so quotas and collections match exactly.
4. **Code shape in the end state.**
   - A scalar field read is one load at a constant offset.
   - Calls are direct (`call8`), by vtable, or by itable or unified interface offset.
   - Arrays are dense with hoisted bounds checks, and `for-of` becomes an index loop.
   - String constants are flash addresses.
   - Scalars stay in SSA with no guards.
   - Polls sit only at back-edges, in recursive cycles, and where a verified 4,096-instruction bound requires them.
   - Panics are cold branches.
5. **Stages.** Each stage is small, independently testable and gated by a board bench (§12):

   | Stage | Content | Planned item |
   |---|---|---|
   | **S0.1-S0.6** | Constant `fast_enabled`, ADD/EQ fix, polls instead of ticks, shared `Str`, frame arena, optional interim flash trims | (a) |
   | **P** | Type flow and pruning | (b) |
   | **S1a** | Sound rules as compile errors | (c) |
   | **S1b** | UVM38 skeleton, panic and Option opcodes, verifier, checked mode | (c), (d) |
   | **S1c** | One guard-free native body, no strict copies | (d) |
   | **S2a** | Typed heap: structs, classes, interfaces, methods | (f) |
   | **S2b** | Typed JSON decode | (e) |
   | **S2c** | Native lists, bytes, strings and loops | (f) |
   | **S2d** | Gate legacy object machinery out of fixed firmware | (f) |
   | **S3a/S3b** | Native calling convention, SSA references, Rule L, typed closures, callbacks and shims | (f) |
   | **S4** | Typed async and generator frames | (f) |
   | **S5** | Generated statics, pools, escape analysis and other measured refinements | (f) |

6. **End state on the board (est.):**

   | Operation | Today (measured) | Final (est.) |
   |---|---|---|
   | Scalar field read / write | 37 / 35 µs | 2-6 / 2-4 cycles |
   | Buffer or string field read | 248 / 292 µs | 2-10 cycles |
   | `readInt16LE` | 16 µs | 7-10 cycles |
   | Empty loop step | 8 µs | 3-6 cycles (`i32`-proven counter); 80-150 cycles (`f64` counter, soft float) |
   | Direct call | not measured (≥40 µs est.) | 15-40 cycles |
   | String constant | malloc 5-12 µs | 1-2 cycles |
   | JSON event | ≈0.5 s per 3 KiB | 0.05-0.2 ms |

   - Compiled TypeScript for the voice assistant: 1,974,556 B (measured) → about 0.2-0.45 MB (est.).
   - Image: 99.07% of 4 MiB (measured) → about 2.1-2.7 MB (est.).
   - Internal RAM: about 24.6 KB freed by flash strings and names (est. from the RAM report), plus smaller objects and frames.

---

## 2. Baseline (grounding)

### 2.1 Costs and code shape today

| Mechanism | Where | Cost |
|---|---|---|
| `CONST` and `MOVE` clone the value; strings are `Value::String(String)` | `runtime/src/execution.rs:613`, `:654-655`; `lib.rs:141` | 5-12 µs malloc+free per string load or move (measured) |
| Every register write runs a quota-checked `assign`: string bytes per reference, a live scan near the limit | `execution.rs:165-192`; `values.rs:545-560`, `:642-672` | Live-object scans; `VALUE_BYTES = size_of::<Value>()` (`values.rs:32`) is 24 B on the board and 32 B on desktop |
| Calls: arguments are `MOVE`d into a window (`compiler/index.mjs:1414-1419`), then `push_frame` allocates a `Vec<Option<Value>>` and clones them; spare vectors exist only for 11-16 registers (`lib.rs:101-108`) | `execution.rs:241-310` | One malloc per call outside 11-16 registers |
| `obj.x` is `CONST 'x'` plus a `CALL __get_property` (GETTER, EQ, branch, GET) | `compiler/library.mjs:91-117` | 37 µs read, 35 µs write; non-scalar results take the full helper frame: 248 / 292 µs (measured) |
| Scalar bridge `uvm_aot_try_property_scalar`: fast/depth checks, kernel, receiver and key match, two `retained_storage_bound`, 16-entry inline cache with `slot_matches`, GC, fatal and control checks, quota-checked assign | `runtime/src/async_execution.rs:25-201` | Reads the key by reference (`:56-60`); only the caller's `CONST` clones it |
| AOT wrapper calls `uvm_aot_fast_enabled`, then `_fast` or `_strict`; strict blocks tick on every instruction; resume switches cover every pc | `aot/src/lib.rs:280-302` | `fast_enabled` is `budget == 0` (`execution.rs:56-58`); `DEFAULT_BUDGET = 0` (`lib.rs:96`); ESP32-S3 passes it (`platforms/esp32s3/src/lib.rs:1541`); workers inherit it (`threading.rs:1362, 1588`) |
| Kinds come from operations: `input_candidates` forces `Number` on opcodes 4..=11, including ADD (string concatenation) and EQ (generic equality) | `aot/src/scalar.rs:432-451` | 24 functions run strict from entry on every call; 25 switch to strict partway (measured) |
| `uvm_aot_tick(ctx, fn, pc)` checks thread fatal state, control, budget and pc bounds, then counts | `runtime/src/aot.rs:604`; `execution.rs:142-163` | 17,404 call sites in fast code |
| Strings: `length` is `encode_utf16().count()` | `values.rs:1597-1608` | O(n) on every read |
| Arrays: `Vec<Option<Value>>` with holes | `values.rs:96-101` | Clone and hole check per read |
| Classes: decorator-capable definition functions even with no decorators | `compiler/classes.mjs:193-235, 278-409` | 8 definition functions, 317,671 B; 555 of 1,379 property-helper calls (measured) |
| Cycle collector: trial deletion; every outside owner is a root | `gc.rs:1-13`: 4,096 nodes, 32,768 edges, 512 KiB scratch, every 64 allocations | — |

### 2.2 Voice-assistant fast code (measured)

53,803 helper call sites:

| Category | Sites |
|---|---|
| tick | 17,404 |
| checkpoint | 5,768 |
| move | 8,534 |
| const | 3,037 |
| set_number | 3,635 |
| prepare_call / finish_call | 1,543 each: 1,004 `__get_property`, 375 `__set_property`, 164 app |
| cell_get | 337 |
| value_op | 789 |
| buffer_op | 154 |
| native_call | 110 |
| await | 108 |

- Guards: 151 entry, 1,312 async restore (341 of them u32), 303 property reloads, 26 buffer reloads.
- Only 24.9% of 23,167 bytecode instructions become native operations. MOVE plus CONST are 69% of the instructions.

### 2.3 Flash and RAM (measured)

- Image 4,155,168 B (99.07%). The stripped-image work reports about 3,959,312 B after SFXI.
- AOT TypeScript 1,974,556 B:

  | Part | Bytes |
  |---|---|
  | `_fast` | 906,383 |
  | `_strict` sections | 949,491, plus about 78.8 KB inlined into 53 wrappers (est.); strict total ≈1.03 MB |
  | Wrappers and single-variant functions | 118,682 |

  - 127.6-131 KB of strict code is reachable only through `fast_enabled`.
  - 8 classes take 737,842 B, of which definitions and constructors are 419,801 B.
  - `sdk/json` is 129,555 B; the `live.ts` scanners are 69,090 B.
- Internal RAM:
  - About 24.6 KB holds constant strings and function names (est.: 832 strings, 12,695 B payload, 277 names).
  - The constant `Vec<Value>` takes about 16 KiB of PSRAM.
  - `ALWAYSINTERNAL=256` sends small VM objects to internal RAM first.
  - Music's minimum free internal RAM is 363-851 B. Measure `MALLOC_CAP_DEFAULT|MALLOC_CAP_INTERNAL`, which excludes the 128 KiB reserve pool.

### 2.4 Conclusion

Today's cost is mostly string clones, frame pushes, per-instruction ticks and string-keyed lookups, not guards:
- **Sound types** remove the strict copies, which saves flash (up to about 1.03 MB).
- **Typed lowering** delivers the speed.
- **Stage 0** attacks the costs that need no language change.

---

## 3. Architecture

### 3.1 Invariants

| # | Invariant |
|---|---|
| I1 | One compiler produces one `.uvm`. The simulator, headless runtime, VM firmware, desktop AOT and fixed firmware all execute the same instructions. |
| I2 | Each register has exactly one rep. Every opcode has a typing rule. Generic opcodes apply only to `Dyn` or runtime refs. Arithmetic is rep-directed: `ADD` on `Str` is rejected in favour of `STR_OP concat`. |
| I3 | Heap types are nominal and declared by descriptors. Every store into the typed heap is verified, so typed heap reads are proven by the verifier itself, not by the TypeScript pass. Generic runtime writes into typed storage (decode, freeze, native completions) convert against the descriptor or trap. |
| I4 | `Dyn` becomes typed only through `UNBOX` or a dominating `TAG_TEST`. Typed values become `Dyn` through `BOX`. |
| I5 | Every surviving runtime check is an explicit opcode with one shared runtime implementation: unwrap, index, key, length, conversion, decode, TDZ, depth, quota. |
| I6 | One typed heap is shared by both executors (§5). Generated code sees only the documented ABI v9 layouts: context header, object header, `Str`, struct field offsets, list header, closure header, spans. It never sees Rust `Value`, `Rc` or `RefCell`. |
| I7 | Reference lifetimes follow Rule L (§5.8) in both executors once S3a sets the typed-section flag. |
| I8 | Fatal panics bypass `catch`/`finally` and report the same kind, message, function and pc in every executor. Decode errors are catchable. |
| I9 | Fixed firmware runs only with budget 0, one body per function, and polls at verified sites. The interpreter and desktop AOT keep budgets. |

### 3.2 Responsibilities

| Component | Owns |
|---|---|
| Compiler (`compiler/`) | <ul><li>TypeScript checking plus the SilicTS soundness pass (`sound.mjs`) and the SilicTS lib</li><li>Type flow and RTA (`typeflow.mjs`): pruning, smart downcasts, devirtualization, interface layout unification</li><li>SilicTS type → rep (`types.mjs`)</li><li>Layout requests, typed IR emission, POLL insertion</li><li>Register sharing within a rep (`registers.mjs`)</li><li>Schema generation (`json-schema.mjs`)</li></ul> |
| Build host (`aot/`, `runtime/src/typed/` linked into `uvm-aot`) | <ul><li>Full package validation and the typed verifier</li><li>Liveness and kill tables; the layout algorithm per target data layout; descriptor generation</li><li>LLVM lowering; derivation of the fixed image (SFXI); later, generated statics</li><li>Layout fingerprint</li></ul> |
| Runtime (`runtime/src/`) | <ul><li>Typed heap: allocation, logical quotas, retain/release slow paths, drop, descriptor tracing for the collector</li><li>`Str`; lists; runtime kinds</li><li>Scheduler, Promises and timers; decode; freeze and Frozen; natives and shims</li><li>Panics; poll slow path; bindings and events</li><li>The interpreter, including checked mode</li></ul> |
| Renderer and platforms | Unchanged. UVM37 widget records are decoded once per mount. |

### 3.3 Trust chain

1. The compiler accepts only sound programs (§4).
2. `verify.rs` re-checks the IR on the build host, without trusting the compiler.
3. LLVM lowering uses only verified facts.
4. The fixed image is linked into the application image, which the bootloader checks by SHA-256 on every boot (the existing SFXI policy).
5. The simulator re-runs the verifier and checked mode, so a compiler bug traps there instead of corrupting the board.
6. The `--typed-debug` desktop build asserts layouts before raw accesses.

---

## 4. Language and representations

### 4.1 Rules enforced at compile time (S1a)

The rule set is critique rules 1-12 plus the user's decisions. The compiler reports each violation as a compile error with a fix-it.

| Rule | Enforcement | Closes |
|---|---|---|
| No `any` from any source: annotations, inference, lib, JSDoc. Ship the SilicTS lib (`noLib` plus `sdk/lib/silicts.d.ts`) with `unknown` and corrected results: `JSON.stringify` overloads, RegExp groups `string \| undefined`, enum reverse lookups `string \| undefined`, `Iterator`/`Generator` TReturn and TNext `undefined`, rejection reasons `unknown`, `setTimeout` callbacks `() => void` | `sound.mjs` + lib | C6 |
| `as` is an upcast under the SilicTS relation, or `as const` | `sound.mjs` | — |
| Smart downcasts: allowed when every class reaching the cast is the target (type flow), or when only members present on every reaching class are used (then lowered as a synthesized interface). Otherwise a compile error suggesting `instanceof` | `typeflow.mjs` | user decision |
| SilicTS assignability at every assignability site (assignment, argument, return, initializer, object-literal property, element, spread, destructuring default, JSX prop, `implements`/`extends`, generic inference):<ul><li>method and setter parameters contravariant;</li><li>mutable fields, elements and index signatures invariant;</li><li>readonly covariant and not assignable to mutable;</li><li>no implicit index signatures;</li><li>optional or default parameters cannot be dropped;</li><li>numeric kinds and `number` disjoint everywhere;</li><li>nominal classes: no structural value typed as a class, no `setPrototypeOf`, no `Object.create(proto)`;</li><li>library generics included (`Map`, `Signal`, `Shared` invariant)</li></ul> | `sound.mjs` relation pass | C1, C2, C7, C8 |
| The SilicTS type, not TypeScript's, sets the rep; kind arithmetic keeps its kind through inference, containers and generics | `types.mjs` | C1 |
| Narrowing is a proof only for `const` locals and never-reassigned parameters. Property paths and closure-assigned `let`s lose narrowing across any call, `await`, `yield` or store ("bind it to a const first"). Getters never narrow. `typeof x === 'number'` narrows to the numeric union. `void` cannot be narrowed or used | `sound.mjs` | C4 |
| Type predicates and assertion functions must be proven by their bodies. Overloads only in trusted `.d.ts` files, or every overload's return type checked against the implementation | `sound.mjs` | — |
| No `!:` and no `let x!:`. Two-phase constructors: fields first, then `this`. Base constructors may not call overridable methods. A TDZ read is a compile error when provable, otherwise a trap (existing message) | `sound.mjs` | C9 |
| Panic and Option forms:<ul><li>`x!` unwraps;</li><li>`a[i]` needs an integer index in range;</li><li>`a[i] = v` needs `i ≤ length`, and `i == length` appends;</li><li>no holes: `delete a[i]` rejected, `length` may only shrink, `new Array(n)` needs a fill;</li><li>missing key panics when the value type excludes `undefined`;</li><li>destructuring without a default is the panic form;</li><li>Option forms: `at`, `get`, `find`, `pop`, `shift`, `?.`, optional properties</li></ul>`exactOptionalPropertyTypes` and `noImplicitOverride` are on | compiler + S1b opcodes | holes |
| Awaiting, resolving or returning a non-Promise with a `then` member is rejected. `yield` is typed `TNext \| undefined` | `sound.mjs` | C3, C5 |
| `JSON.parse<T>` / `decode<T>` need a concrete `T` (S2b). Native results and callback arguments come from descriptors that generate or check the `.d.ts` | compiler, bindgen | — |
| Generics are monomorphized by rep, at most 16 rep instances per generic function or class; beyond that a compile error lists them. All native refs share one instance, and so do all runtime refs | `types.mjs` | — |
| Extracting a method that uses `this` without calling it is rejected (wrap it in an arrow) | `sound.mjs` | — |
| Spread copies the statically declared fields of the source type (documented deviation) | `sound.mjs` | width subtyping |

**Migration** (report-holes and critique):
- 10 unsafe casts. 8 of them are in the SDK; they become typed bindings such as `NativeThreadHandle<T>` → `Frozen<T>` and typed `createRef<T>`. `canvas/index.ts:208` uses `implements`.
- 2 `!`, 4 `any` in SDK `.d.ts` files, and about 18 `any`-typed expressions.
- 7 kind-to-number widenings in `examples/music` (need `Number()`), and 8 number-to-kind sites (need `u8()` and so on).
- `Fields`/`Headers` get `| undefined`. One `length` growth.
- The wifi-server casts move to `JSON.parse<LedCommand>` in S2b; until then they use `JsonValue` narrowing.
- Tests that use `any` (for example `tests/loose-equality.test.mjs`, 6 uses) become typed or turn into rejection tests.

### 4.2 Representation classes

| Rep | Board, native | Interpreter `Value` | Notes |
|---|---|---|---|
| `F64` | `double` SSA (soft float) | `Number` | binary64 unchanged |
| `F32` | `float` (FPU) | `Primitive(9)` | |
| `I8`…`I64`, `U8`…`U64`, `Isize`, `Usize` | native width; 64-bit kinds in register pairs | `Primitive(k)` | wrapping per UVM24; conversions checked |
| `Bool` | `i1` (`u8` in memory) | `Bool` | |
| `Opt(S)` (scalar, only where the type is `T \| undefined` or `T \| null`) | `{S, i1}` SSA; in structs, 1 presence bit (2 bits if both null and undefined are members) | `Undefined`/`Null` or S | zero cost when presence is proven |
| **Native refs** (thin pointer to a header object, §5) | | | |
| `Str` | `uvm_str*` | `String(Str)` | constants immortal in flash |
| `Struct(D)` exact, `Class(C)` (C or subclass), `Iface(I)`, `RefUnion(set)` | object pointer | `Heap(ObjRef)` | tag = header `cls`; `instanceof` is a class-id range test |
| `List(K)` | `uvm_list*`, dense | `Heap(ObjRef)` | K any rep; elements unboxed for scalars, pointers for native refs, `Value`s for runtime refs |
| `Fn(sig)` (closure) | `uvm_closure*` | `Heap(ObjRef)` | from S3b; before that, `Callable` in a slot |
| `Cell(T)` | `uvm_cell*` | `Heap(ObjRef)` | from S3b; before that, `Cell` in a slot |
| `Nullable(R)`, R a native ref | 0 = undefined, 1 = null (pointers are 4-aligned) | `Undefined`/`Null`/R | the niche costs no space |
| **Runtime refs** (Rust `Value` in a runtime-owned slot; helpers only) | | | |
| `Bytes` (Buffer, Uint8Array, ArrayBuffer, DataView, typed views) | slot; `(ptr, len)` span via helper, hoisted | existing variants | backings never shrink, so spans stay valid while the slot holds the object |
| `Promise(T)`, `Map(K,V)`, `Set(K)`, `Dict(T)`, `Iter(T)`, `Gen(Y,R,N)`, `RegExp`, `Date`, `BigInt`, `Handle(kind)`, `Thread(T)`, `Frozen(T)`, `Error` objects of runtime origin | slot | existing variants | element and payload types tracked by the verifier |
| `Dyn` (`unknown`, mixed scalar/ref unions, catch values, `JsonValue`) | slot | any `Value` | narrowed by `TAG_TEST` + `UNBOX` |
| `StrEnum(id)` (literal string unions), S5 | `u8`/`u16` index into a flash `Str` table | `Primitive(u8)` + table | until S5 it is `Str` |

A struct field of a native-ref rep is a 4-byte pointer (8 bytes on 64-bit hosts). A struct field of a runtime-ref rep is an inline `Value` slot: its logical size is 16 B, its physical size is `size_of::<Value>()`, and it is opaque to native code. Lists of runtime refs are `Vec<Value>`.

### 4.3 Why two reference classes

- Native refs are the hot kinds: field-heavy objects, strings, arrays, closures. They get the full C-like code shape.
- Runtime refs are kinds whose operations are runtime work anyway (hashing, scheduling, hardware, freezing). Keeping them as `Value`s avoids converting about 20 `Rc` variants and their weak registries, which keeps old-package accounting byte-exact.
- Bytes are the one hot runtime kind. Native code reads them through a span fetched once per definition, and buffer operations borrow struct fields directly (§7.6).
- S5 may promote a runtime kind to a native ref if the bench shows it is hot (for example `Map.get` in a loop).

---

## 5. The typed heap: one memory model for both executors

### 5.1 Header and ownership

```c
typedef struct { uint32_t rc; uint16_t cls; uint16_t flags; } uvm_header;   // 8 B on every target
// rc: 0..0x7FFFFFFF ordinary owner-local count; >= 0x80000000 not owner-counted:
//     0xFFFFFFFF immortal (flash/package constants); other values reserved (future frozen interiors)
// cls: index into the descriptor table (classes, literal layouts, list element reps, closure
//      capture layouts, cells, async frames, Str = 1)
// flags: bit0 GC_TRACKED, bit1 ASCII (Str), bit2 GROWN (Str with capacity), others reserved
```

- **Inline retain** (native code, and `ObjRef::clone` in Rust):

  ```
  l32i a8, p, 0; bltz a8, .skip; addi a8, a8, 1; s32i a8, p, 0
  ```

  4 instructions, about 4-5 cycles (est.). Pointer values below 8 (niches) skip.
- **Release** is the same with `addi -1`. Reaching 0 calls `uvm_rt_drop(obj)`, which:
  1. walks the descriptor's native-ref offsets and inline slots with an explicit worklist (no recursion);
  2. un-charges the logical size;
  3. frees the block.
- A count overflowing 0x7FFFFFFE panics (`rc_overflow`). Memory quotas make this unreachable in practice.
- **Ownership.** Objects are owner-local. A thread-local current-owner pointer locates the counters. Workers have their own heaps (§5.11).
- **No Rust borrows of bodies.** Typed-heap bodies are plain memory owned by `runtime/src/typed/heap.rs`, not `RefCell`s. Rust reads and writes them through raw-pointer accessors that never hold a reference across a return to native code or across application re-entry. Miri tests cover the accessors.

### 5.2 Strings (`Str`)

```c
typedef struct { uvm_header h; uint32_t len;   /* UTF-8 bytes */
                 uint32_t units;               /* UTF-16 length */
                 uint32_t hash;                /* FNV-1a; 0 = not yet computed */
                 /* uint8_t bytes[len] */ } uvm_str;        // 20-byte header
```

**Constants** are immortal:
- **Fixed firmware:** the builder lays out the constant pool of the fixed image as 4-aligned `uvm_str` records in flash (SFXI descriptor v3), with `units`, `hash` and the ASCII flag precomputed. A constant load is the record's address and never allocates.
- **Desktop and simulator:** one block per loaded package holds every constant record. The package outlives every mount, and disposal drops all values first. A debug assertion checks this.
- Function names become `&'static str` in fixed firmware.

**Heap strings** are immutable and reference counted; copying one is a retain.
- `STR_OP append` (the compiled form of `s += x`) appends in place when `rc == 1`, the string is not immortal and the capacity suffices.
- The capacity of a string with the `GROWN` flag is `max(16, next_pow2(len))`. This is a deterministic rule shared by both executors, so no capacity field is needed.
- Otherwise append allocates a new string with doubling.
- `s += x` loops are therefore amortized O(n).

**Operations:**

| Operation | Cost |
|---|---|
| `length` | one load |
| `charCodeAt`, `s[i]`, `slice` on ASCII strings | O(1) byte indexing |
| the same on non-ASCII strings | O(n) unit walk, as today |
| equality | pointer, then `len`, then both hashes if known, then `memcmp` |
| `STR_SWITCH` | hash dispatch plus one confirming `memcmp` |
| concatenation (`STR_OP concat_n`, template literals) | one exact allocation; numbers formatted by the same code as `Value::display` |

**`Value::String(Str)` arrives in S0.4 for every package version.**
- For UVM≤37 packages, quotas keep the legacy rule: `string_bytes()` per reference, unchanged numbers.
- The legacy accounting constant `VALUE_BYTES` is pinned to its previous per-target value, 32 on 64-bit hosts. The value changes because `Str` shrinks `Value` on desktop.

### 5.3 Structs: classes, object literals, module statics

```
[ uvm_header 8 B ][ gc index u32, only for cyclic-capable layouts ][ presence words, only if optional scalars ]
[ fields at physical offsets ...]
```

**Physical layout.** One deterministic algorithm in `runtime/src/typed/layout.rs`, parameterized by pointer size and shared by the builder and the runtime:
1. The parent's physical layout is a prefix, so upcasts and inherited field reads are free.
2. Then the unified interface prefix chosen by type flow (§6.4), in interface declaration order.
3. The remaining fields sorted by alignment, descending, stable by declaration order.

**Enumeration order** is a separate per-descriptor table:
- for classes: parent fields, then own fields, in declaration order (JavaScript definition order);
- for object-literal sites: the written key order.

Two literal sites `{a, b}` and `{b, a}` of the same type share physical offsets, so access is monomorphic, but have different descriptors for enumeration. `Object.keys`, `JSON.stringify`, `console.log`, spread, `for-in` and freeze walk the enumeration table. Methods and accessors are not own properties.

**Optional fields** (`p?: T` under `exactOptionalPropertyTypes`):
- Native-ref fields use the null niche, where absent = 0.
- Scalar fields use a presence bit.
- `'p' in o` tests presence. `delete o.p` is allowed only on optional fields and clears presence. Absent fields are omitted by `Object.keys` and `JSON.stringify`.

**Other members:**
- **Private `#x`:** an ordinary field. Brand checks become class-range tests.
- **Statics and module variables:** class static members and module-level variables live in one immortal per-module static struct for the mount (`MODULE_GET`/`MODULE_SET`). This replaces the cells used for module state today (337 `cell_get` sites).
- **Built-in errors:** `Error`, `TypeError`, `RangeError`, `SyntaxError` and `AggregateError` become built-in struct classes, so `class MyError extends Error` is an ordinary nominal subclass. `IS_ERROR` is a class-range test.

**Descriptor** (generated per target, in flash for fixed firmware):

```c
typedef struct {
  uint16_t cls, last_descendant;   // DFS preorder: instanceof = cls <= x && x <= last_descendant
  uint16_t kind, flags;            // STRUCT/LIST/CLOSURE/CELL/FRAME/STR; ACYCLIC, DECORATED, FREEZABLE, PRINTABLE
  uint32_t logical_size, physical_size;
  const uint16_t *ref_offsets;  uint16_t ref_count;    // native-ref fields: drop + trace
  const uint16_t *slot_offsets; uint16_t slot_count;   // inline runtime Value slots
  const uvm_field *fields;      uint16_t field_count;  // enumeration order: name Str*, rep, offset, flags
  const void *const *vtable;    uint16_t vtable_len;   // flash; RAM copy only for DECORATED classes
} uvm_desc;
```

### 5.4 Lists, closures and cells

```c
typedef struct { uvm_header h; uint32_t len, cap; void *data; } uvm_list;     // dense, no holes
typedef struct { uvm_header h; uint32_t fn; const void *code; /* typed captures */ } uvm_closure; // S3b
typedef struct { uvm_header h; /* one value at offset 8 */ } uvm_cell;                            // S3b; TDZ flag in h.flags
```

- `cls` encodes the element rep or capture layout, so tracing and printing know the contents.
- `code` is the native entry, set by native code, or null when interpreted. A package runs in exactly one executor.

**Data layout of `List(K)` by element rep:**

| Element rep | Layout of `data` |
|---|---|
| `number[]` | contiguous `f64` |
| `i32[]`, `u8[]` and other kinds | packed at the natural width |
| `boolean[]` | bytes |
| native refs | pointer vector |
| runtime refs | `Vec<Value>` |
| `(number \| undefined)[]` | values plus a presence bitmap |

UVM25 packed arrays and typed arrays remain `Bytes`-family runtime kinds with their own semantics.

### 5.5 Runtime refs inside the typed heap

- Struct fields, list elements and closure captures of runtime-ref reps hold an inline `Value`. Native code passes `(object, slot offset)` to helpers and never reads the bytes.
- `Frozen<T>` stays the `frozen.rs` block (§5.11).
- Dictionaries (`Dict(T)`, `Record<string, T>`, index signatures) use today's null-prototype `Properties::Dictionary` storage with typed values.

### 5.6 `Value` in the interpreter

| Variant | Contents |
|---|---|
| `Value::String(Str)` | S0.4 |
| `Value::Heap(ObjRef)` | structs and lists from S2a; closures and cells from S3b |
| Other variants | unchanged |

- **Reads and writes.** `FIELD_GET`/`FIELD_SET` call `typed::heap::load_field` / `store_field`, the same accessors the native helpers use. A store converts the `Value` to raw bits per descriptor and traps on a kind mismatch. In unchecked VM firmware this conversion is the memory-safety backstop, and it is cheap.
- **Generic operations** read descriptors: display, equality, `Object.keys`, stringify, freeze, the collector.

### 5.7 Quotas (UVM38)

- **One combined managed quota of 4 MiB** in *logical* bytes, the same value as today. Logical sizes are fixed by package-v38 for a 32-bit target:

  | Kind | Logical size |
  |---|---|
  | Header | 8 |
  | Native-ref field | 4 |
  | Runtime slot | 16 |
  | `f64` | 8 |
  | `Str` | 20 + len (or 20 + cap when `GROWN`) |
  | List | 20 + cap × element size |
  | Closure | 12 + captures |
  | Struct | rounded up to 8 |

  Binary payloads keep their existing charges.
- **Charge and un-charge.** Allocation, growth and shrink charge; free un-charges. These are O(1) counters with no registry scan and no per-register string accounting.
- **Container limit.** It stays 1,024 live containers (structs, lists, dicts, maps, sets, iterators, regexps), counted O(1). Whether to raise it is open decision 2.
- **Same numbers everywhere.** Desktop, i686 and the board charge identical numbers. This fixes the `VALUE_BYTES` divergence for UVM38.
- **UVM≤37** packages keep the legacy rules and numbers.

### 5.8 Rule L: reference lifetime (both executors, from S3a)

> A reference held in register `r` is released at the first program point where `r` is not live:
> - immediately after the last instruction that reads `r` on that path; or
> - at the entry of a successor block in which `r` is dead; or
> - immediately after its definition if it is never read.
>
> Liveness is backward liveness over the verified CFG, including exception-handler, finally, await-resume and generator edges. Registers are null-initialised at function entry, and releasing an empty register does nothing.
>
> A call instruction reads its argument window, so argument references live until the call instruction completes. The callee holds only references it creates itself.

- **Computation.** `runtime/src/typed/liveness.rs` computes the kill tables in the safe loader and in `uvm-aot`. It is one function, so both executors get identical tables.
  - The interpreter applies the "after" and "block entry" kill lists per pc: one range check per instruction (est. 1-3% of interpreter time).
  - Native code releases at exactly those points. It may turn a retain/release pair into a transfer only when that does not move a free point, for example a `MOVE` at the last use.
- **Why it is exact.**
  - Free points are identical in both executors.
  - Quota checks, container counts and collection triggers happen only at allocations.
  - No user code runs on a free: there are no finalizers or `WeakRef`.
  - So quota-failure points, collection results and handle-drop timing are identical. This closes the judges' lifetime-parity finding.
- **+0 parameters are consistent with the rule.** The caller's window register is live until the call completes, so a callee that borrows a parameter without counting it never shortens or extends a lifetime.
- **Before S3a** native code keeps references in the shared frame slots and the interpreter keeps today's release-on-redefinition-or-exit rule, so parity holds by construction. S3a sets the typed-section flag `LIFETIME_KILL`, and both executors switch together.

### 5.9 Cycle collection

- The trial-deletion collector (`gc.rs`) keeps its bounds and its trigger (every 64 logical allocations). Both executors count the same allocations.
- **Native-object nodes.** Collector nodes gain a native-object kind traced through `ref_offsets` and `slot_offsets`.
- **Registration only where needed.** The compiler computes `ACYCLIC` over the closed type graph: a layout is acyclic when no path of native-ref or runtime-ref fields can reach a cyclic-capable layout (closures, cells, frames, Promise, `Dyn`, Map, Set and Dict values are cyclic-capable when their element types allow it). Only cyclic-capable objects are registered: `GC_TRACKED` flag, plus a `u32` registry index after the header. Strings, `number[]`, plain data records and most decoded JSON are never registered.
- **No stack maps.** Native SSA locals and arena slots hold counted references, so they are outside roots, exactly as the algorithm already assumes ("every outside owner is a root"). Borrowed values derive from counted owners in callers that outlive them. The collector runs only inside allocation calls.

### 5.10 Reset, disposal, panic

- **Throws.** A thrown exception travels as status `THROWN` through native frames. Each function has one cleanup ladder: shared release blocks ordered by definition, which LLVM merges. The ladder releases the references live at that point. Thrown exceptions need it for correctness anyway.
- **Panics.** A panic sets status `TRAP` and branches to the same ladder, so it leaks nothing, adds no landing pads, and runs no `catch`/`finally`. This is AGENTS.md:55.
- **Reset and disposal** happen between turns, so no native frame is live. The order is unchanged:
  1. cancel and join workers;
  2. release hardware and native-async work;
  3. drop roots: states, queues, timers, widget callbacks, module statics, arena;
  4. run a final collector pass;
  5. check (debug builds) that zero typed objects are live.

### 5.11 Threads and `Frozen`

- Each owner has its own heap, counters, arena and interrupt word. The descriptor tables are immutable statics shared by all owners.
- **Struct instances never cross owners.** The compiler checks transferability by generalizing `compiler/callback-contracts.mjs`. Transferable values are scalars, `Str` (copied into a frozen block or the receiving heap), `Frozen<T>` and synchronized handles.
- **Freezing** walks descriptors in enumeration order into the existing `frozen.rs` block, with the same limits. On a `Frozen<T>` node, field *i* is declaration field *i*, so `f.x` is an O(1) field-index helper (`FROZEN` selector of `SEQ_OP`), about 20-40 cycles (est.).
- `Frozen<T>` is deeply readonly at compile time and never assignable to `T`. The runtime write check stays as defence in depth.
- Same-layout frozen arenas are an S5 option.

---

## 6. Typed IR (UVM38)

### 6.1 Type section (stripped from the fixed image; the builder turns it into statics)

1. A deduplicated type table, including element and payload types for runtime refs.
2. Per-function register reps (`u16` each), signatures (parameters, result, async or generator flag, fallibility) and the `sound` flag.
3. Descriptor requests: classes (parent, fields with rep and flags, methods, accessors, statics, decorators), literal layouts with written order, interfaces (members: field, method or accessor), list element reps, closure capture layouts.
4. Cast proofs (for `CAST_CLASS`), tag sets (for `TAG_TEST`), string-switch tables, decode schemas (constant tag 10, S2b).
5. A features word:

   | Bit | Name | Stage |
   |---|---|---|
   | 0 | `TYPED` | S1b |
   | 1 | `HEAP` | S2a |
   | 2 | `DECODE` | S2b |
   | 3 | `SEQ` | S2c |
   | 4 | `LIFETIME_KILL` | S3a |
   | 5 | `CLOSURES` | S3b |
   | 6 | `FRAMES` | S4 |

   Loaders reject unknown bits. The interpreter keeps accepting every published combination. UVM38 is frozen at the end of S4; later changes go to UVM39.

The compiler emits the type section. The verifier recomputes everything it can (layouts, vtables, itables, ACYCLIC flags, cast proofs, kill tables) and rejects any mismatch.

### 6.2 New opcodes (provisional numbering; package-v38 fixes it)

| Op | Name | Semantics |
|---|---|---|
| 65 | `POLL` | cancellation and watchdog poll site (§7.10) |
| 66 | `PANIC a=kind, c=detail` | unconditional fatal panic: exhaustive-switch default, unreachable arm |
| 67 | `UNWRAP a, b` | `x!`: panic `unwrap` on null or undefined. The verifier proves presence when a dominating test exists, and then the AOT emits nothing |
| 68 | `TAG_TEST a, b, c=tag set` | typeof, instanceof, discriminant, is-some; result `Bool` |
| 69 | `BOX a, b` | typed → `Dyn` |
| 70 | `UNBOX a, b` | `Dyn` → `rep(a)`. Traps `typed violation` on mismatch; free after a dominating `TAG_TEST` |
| 71 | `CAST_CLASS a, b, c=proof` | proven smart downcast. Verified against the builder's own type flow; checked mode verifies membership |
| 72 | `STRUCT_NEW a, b=descriptor, c=window` | allocate and initialize every field in declaration order (two-phase rule) |
| 73 / 74 | `FIELD_GET a, b, c=field` / `FIELD_SET a, b, c=field` | typed field access; `readonly` enforced at build time |
| 75 / 76 | `IFACE_GET` / `IFACE_SET` | interface member access (§6.4) |
| 77 | `CALL_VIRTUAL a, b=method, c=window` | receiver in `window[0]`; class-id dispatch |
| 78 | `CALL_IFACE a, b=member, c=window` | interface dispatch |
| 79 / 80 | `MODULE_GET` / `MODULE_SET` | module static struct fields |
| 81 | `SEQ_GET a, b, c=index` | panic form for lists, strings, bytes and typed arrays |
| 82 | `SEQ_SET a, b=index, c=value` | panic form; `index == length` appends on lists |
| 83 | `SEQ_AT a, b, c` | Option form |
| 84 | `SEQ_OP a, b=window, c=selector` | new, len, push, pop, shift, truncate, slice, fill, copy, frozen-field and others |
| 85 | `STR_OP a, b=window, c=selector` | concat_n, append, eq, cmp, len, code_at, slice, from_number, and others |
| 86 | `STR_SWITCH a, c=table` | hash-dispatched jump |
| 87 | `CLOSURE_NEW a, b=fn, c=captures` | typed closure (S3b) |
| 88 | `DICT_OP a, b=window, c=selector` | get (panic), get_opt, set, has, delete, keys |

- `VALUE_OP` selectors 209 (`JSON.parse<T>`, throws) and 210 (`decode<T>`, Result) carry decoding.
- **Existing opcodes, typed:**

  | Opcode | Typed meaning |
  |---|---|
  | `CONST` | typed constants |
  | `MOVE` | same rep only |
  | `ADD`…`LE`, `NOT`, `NEG` | rep-directed |
  | `CALL` (33) | direct call, receiver in the window for methods |
  | `INVOKE` (40) | closure call by signature |
  | `PRIMITIVE` | kind operations and checked conversions |
  | `AWAIT`, generators, Promise operations, `NATIVE_CALL` | typed by descriptors |
  | `THROW`, `catch` | catch values are `Dyn` |

- **What disappears.** `VALUE_OP GET`/`SET` with string keys are legal only on `Dict` and `Dyn` paths. The compiler emits no `__get_property`/`__set_property` helpers in UVM38.

### 6.3 Classes

- **Single inheritance.** Classes are nominal. Class ids are assigned in DFS preorder, so `instanceof` is a range test.
- **Dispatch.**
  - A method never overridden among instantiated classes (type flow plus RTA) is a direct `CALL`.
  - Otherwise it is `CALL_VIRTUAL`, lowered through a flash table per virtual method indexed by `cls - root.lo`: one load and a `callx8`.
  - `super.m()` is a direct call.
  - Accessors are methods. On final classes, trivial getters are inlined.
- **Construction.** `STRUCT_NEW` plus a direct call to the constructor body. Undecorated classes have no definition function, prototype object, environment, `keyN`/`initN` or `runInitializers` (removes 317,671 B, measured).
- **Decorated classes** (only `examples/classes/meter.ts` today):
  - The layout stays static.
  - Method decorators run once at class definition and write the class's RAM vtable copy (`DECORATED` flag). The replacement must have the method's type, which TypeScript checks.
  - Field decorators become initializer calls in the constructor.
  - `addInitializer` becomes a per-class static list.
  - Decorators never fall back to `Dyn`.

### 6.4 Interfaces and smart downcasts

`typeflow.mjs` computes `C(I)`, the set of descriptors reaching `I`-typed values. For each member, the lowering is the first that applies:

1. **Unified offset.** The layout algorithm places `I`'s fields as a common prefix in every descriptor of `C(I)` when that is compatible with superclass prefixes and other interfaces. Member access is one load.
2. **At most 4 implementers with different offsets:** a compare chain on `cls`, with direct loads or calls in each arm. The chain is exhaustive over a proven set, and its default arm is a `PANIC` that cannot be reached.
3. **More than 4:** a per-member table indexed by `cls - min(C(I))` (u16 offsets or code pointers in flash). 3-4 dependent loads.
4. **Accessor-backed in some implementer** (for example `CanvasRef.current`): the table entry is a getter. Plain-field implementers get a generated thunk.

- **Interface methods** use (2) or (3) with code pointers.
- **Smart downcasts.** `x as Dog`, with reaching set `{Dog}`, becomes `CAST_CLASS`, which costs nothing. With reaching set `{Dog, Cat}` and only shared members used, the result gets a synthesized interface type lowered as above. The build log reports megamorphic sites.

### 6.5 Verifier (`runtime/src/typed/verify.rs`, used by `uvm-aot` and the safe loaders)

1. All of today's package validation: handler tables, operands, binding purity, native descriptors, and the rest.
2. One rep per register, and a typing rule for every opcode. Generic opcodes only on `Dyn` or runtime refs.
3. Definite assignment on all paths, including across awaits, yields and handlers.
4. Field, element and capture reps. `STRUCT_NEW` complete. No `readonly` or `Frozen` writes.
5. Signatures at every call:
   - direct and closure calls (`CLOSURE_NEW` function signature against the register's `Fn` rep);
   - vtable variance (overrides widen parameters and narrow results);
   - itables over every implementer;
   - native descriptors;
   - runtime-invoked callbacks.
6. Nominal relations only. Structural conversions are explicit IR.
7. `CAST_CLASS` re-proven by the builder's own class-flow analysis over the bytecode.
8. Nullness flow on registers. Each `UNWRAP` is marked proven when a dominating `TAG_TEST` and branch, or a non-nullable definition, exists; the AOT then emits nothing for it.
9. Layouts, descriptors, ACYCLIC flags, vtables and itables recomputed and compared.
10. Invariant container type arguments. Transferability at thread boundaries.
11. Exhaustive switches end in `PANIC`, never in LLVM `unreachable`.
12. Liveness and kill tables (when `LIFETIME_KILL` is set).
13. Poll placement: every loop has a `POLL` on its back-edge, every recursive cycle has one at entry, and the poll-free bound is at most 4,096 instructions (§7.10).
14. Generic instance counts.

**Device-side work in fixed firmware.** The device runs none of this. The fixed image carries no type section, and its builder parses the derived image once before publishing it (existing SFXI rule).

### 6.6 UVM≤37 packages

- The interpreter accepts them unchanged.
- The fixed builder compiles them with the ABI v8 emitter, which keeps the S0 improvements, and prints a hint to recompile.
- VM firmware and the desktop keep them indefinitely.
- New packages are always UVM38.

---

## 7. Native code shapes (AOT ABI v9) and costs

**Assumptions** (all est. unless noted):
- 240 MHz, so 1 µs is 240 cycles.
- Internal SRAM load: 1 cycle.
- PSRAM through the data cache: 1-2 cycles on a hit, about 50-150 cycles on a line fill.
- `call8`/`callx8` + `entry` + `retw`: 6-10 cycles; window overflow: 30-50 cycles.
- Soft float: `__adddf3`/`__muldf3` 50-120 cycles, `__divdf3` 150-400 cycles, compares 20-60 cycles.
- malloc+free: 5-12 µs (measured).

### 7.1 Context header (documented `repr(C)` prefix of the opaque `Context`, introduced in S0.3)

```c
typedef struct {
  const _Atomic uint32_t *interrupt; // owner interrupt word, internal RAM (PSRAM-safe atomics)
  uint32_t function, pc;             // failure position, stored only before fallible helpers / on failure paths
  uint32_t depth;                    // frames, maintained only where §7.10 requires
  uint32_t status;                   // pending status of value-returning typed calls (S3a)
  void *const *modules;              // module static structs (S2a)
} uvm_ctx_header;
```

ABI v9 grows additively. The native registration carries a features word (`POLL`, `TYPED`, `HEAP`, `SEQ`, `SSA_REFS`, `CLOSURES`, `FRAMES`), which is checked at attach together with the existing identity and fingerprint checks and a layout fingerprint.

### 7.2 Field read and write

**S2a (receiver held in a shared frame slot):**

```llvm
%p7 = call ptr @uvm_aot_heap_ptr(ptr %ctx, i32 7)     ; once per definition of r7, hoisted: ~10-20 cycles
%a  = getelementptr inbounds i8, ptr %p7, i32 24      ; Point.x, offset fixed by the builder
%x  = load double, ptr %a, align 8                    ; l32i; l32i
```

- **S3a (receiver in SSA):** the helper disappears and the read is `l32i a8,a2,24; l32i a9,a2,28`, 2-4 cycles.
- **Writes:** `s32i ×2`.
- **Optional scalar field:** load the presence word, `bbci`, then the load: 4-5 cycles.
- **Native-ref field read used locally (borrowed):** 1 load. If it escapes, add an inline retain: 5-7 cycles.
- **Native-ref field write:** retain the new value (skipped for a transfer or an immortal value), load the old value, store, inline release (cold drop): 10-16 cycles.
- **Runtime-ref field** (`call.ring: Buffer`): `uvm_aot_slot_load(ctx, dst, obj, off)`, about 40-100 cycles. A buffer operation borrows it directly: `uvm_aot_bytes_copy(ctx, dst_obj, dst_off, src_obj, src_off, …)`, so the field read costs nothing extra (A's borrowed operand form).
- **PSRAM-resident objects** pay one line fill on first touch.

**Soundness of the raw pointer:**
- Structs never move or reallocate.
- The slot or SSA owner keeps the object alive.
- The AOT re-derives the pointer after every redefinition of the owning register.
- No Rust borrow of the body exists (§5.1).

**Today vs final:** 37 / 35 µs (measured) against 2-6 cycles (est.).

### 7.3 Method, virtual, interface and closure calls

| Case | Shape | Cycles (est.) |
|---|---|---|
| Direct or monomorphic (S3a) | `mov a10,ctx; mov a11,self; call8 C_m` + status test | 15-40 |
| Virtual | `l16ui a8,self,4; addi; addx4; l32i a8,tbl; callx8` | +3-6 |
| Interface, unified offset | 1 load | +0 |
| Interface, ≤4 implementers | `cls` compare chain + direct call | +3-8 |
| Interface, table | 3-4 loads + `callx8` | +6-12 |
| Closure (S3b) | `l32i code,clo,12; callx8` with `(ctx, clo, args)` | 10-20 |
| Runtime → application (timer, event, reaction) | typed entry trampoline | 30-60 per dispatch |

- **Calling convention (S3a).**
  - Internal functions use LLVM `fastcc`: `T f(ctx, [self | closure], args…)`. Scalars are native, and native refs are +0 borrowed pointers.
  - Results are owned (+1).
  - Status is published in `ctx->status`; callers of fallible callees test it (`l32i; bnez`) and branch to the cleanup ladder. Infallible callees are proven by the verifier: no allocation, panic, throw, poll or fallible call. They skip the test.
  - The alternative, a `{i32, T}` struct return, is benchmarked in S3a and adopted if the Xtensa backend returns it in registers.
  - Callers fill in default parameters for known callees. That removes, for example, the 10 entry guards of `Context.emit`.
- **Before S3a** (S2a-S2c): typed calls still use `prepare_call`/`finish_call` frames in the arena, but with no property lookup or key strings: about 1-4 µs per call (est.).
- **Today:** a method call is a 37 µs+ member read, then `INVOKE_METHOD` with a frame malloc and argument clones. ≥40 µs (est.; not measured).

### 7.4 Arrays and loops

```ts
for (let i = 0; i < xs.length; i++) sum += xs[i];   // xs: number[]
for (const b of buf) crc = table[(crc ^ b) & 0xff] ^ (crc >>> 8);  // buf: Buffer, table: u32[]
```

```llvm
; S3a: xs in SSA; len/data are header loads (S2c: one @uvm_aot_list_span call, hoisted)
%len  = load i32, ptr %xs.len
%data = load ptr, ptr %xs.data
loop:
  %c = load atomic i32, ptr %int monotonic, align 4      ; back-edge poll, 2-3 cycles
  br i1 (icmp ne %c, 0), label %poll_cold, label %head
head:
  br i1 (icmp ult %i, %len), label %body, label %exit     ; loop test implies the bound
body:
  %v = load double, ptr (getelementptr double, ptr %data, i32 %i)
  %s = call double @__adddf3(double %s0, double %v)
```

| Operation | Cycles (est.) |
|---|---|
| Element access + loop control | 6-10 |
| `__adddf3` | 50-120 (dominates); `i32[]`/`u8[]` loops 5-8 per element, C parity; `f32[]` 6-12 |
| `xs[i]`, not hoisted | 6-7 (`bgeu` to a cold panic) |
| `xs[i] = v`, `i < len` | 4-5 |
| `xs[xs.length] = v` / `push` | 10-20 amortized (`uvm_rt_list_push`); other out-of-range writes panic |
| `a.length = n` | allowed only for `n ≤ len`; releases the dropped elements |
| Fractional or `NaN` `number` index | about 10 integer operations on the bits (no soft-float compare), then a panic |

- **Hoisting rule.** `len` and `data` are loop-invariant when the body contains no push, pop, shift, splice or length store on any list of the same element rep, and no call whose effect summary (computed by the builder per function) may change such a list. Otherwise they are reloaded after each such operation, never guarded.
- **`for-of` over a list** becomes an index loop that re-reads `length` each step: JavaScript's iterator semantics, so it stays mutation-aware.
- **`Array.map`, `filter`, `forEach`, `reduce`, `find`, `some`, `every`** are compiler intrinsics lowered to typed loops (today they are bytecode helpers, `library.mjs:397-412`). Literal callbacks are inlined. `map` keeps its length snapshot and its "skip once `k ≥ length`" rule.

### 7.5 Strings

| Source | Shape | Cost (est.) |
|---|---|---|
| `'abc'` (S0.4) | `uvm_aot_const` writes an immortal `Str` into the slot | 20-40 cycles, no allocation (today 5-12 µs) |
| `'abc'` (S3a) | `l32r a10, .Lstr17` | 1-2 cycles |
| `s.length` | 1 load | O(1) (today O(n)) |
| `a === 'idle'` | pointer, `len`, hash, `memcmp` | 3-20 |
| `switch (s)` over constants | hash dispatch + 1 `memcmp` | 20-60 |
| `` `${a}:${n}` `` | `STR_OP concat_n`: one allocation | 1 malloc + copy |
| `s += x` in a loop | in-place append when uniquely owned | amortized O(n) |
| literal union `mood === 'idle'` (S5 `StrEnum`) | `beqi` | 1 |

### 7.6 Bytes

- `uvm_aot_bytes_span(ctx, slot) → {ptr, len}` is fetched once per definition of the holding register. It is valid while the slot holds the object, because backings never shrink.
- `buf[i]` is `bgeu; l8ui`, 2-3 cycles.
- `buf.readInt16LE(o)` is `addi; bltu → panic; l8ui; l8ui; slli; or; sext`, 7-10 cycles. Today it costs 16 µs (measured).
- Out-of-range reads panic. Today they return `null` (`buffers.rs:405-418`).
- Copy, fill and Base64 operations take borrowed `(object, slot offset)` operands.

### 7.7 Options, unions, `Dyn`

| Source | Lowering | Cost |
|---|---|---|
| `x!`, proven | nothing | 0 |
| `x!`, unproven | `beqz`/`beqi 1` → cold `uvm_aot_panic(ctx, UNWRAP, fn, pc)` | 1-2 cycles |
| `x?.y`, unproven | branch on the niche | — |
| `x?.y`, proven | plain field read | — |
| `a ?? b` | `select` | — |
| `RefUnion` narrowing | read `cls`, range or compare | 2-4 cycles |
| `Dyn` | `uvm_aot_tag(ctx, slot)` + `UNBOX` helper | 20-40 cycles; appears only where the program has `unknown` |

### 7.8 Numbers

- **`number`** stays binary64 in SSA, with soft-float calls. There are no guards, no boxing, and no `set_number` flushes (3,635 sites today, measured).
- **Kinds** use native ALU operations: wrapping integers, FPU `f32`. Checked conversions are a range and exactness test plus a cold panic.
- **`i32` lowering by proof.** Extend `aot/src/integer.rs:390-457` into a typed range analysis. A `number` SSA value that is integral, inside `i32`, and not possibly `-0` is kept as `i32`.
  - The analysis tracks a may-be-negative-zero bit. Multiplication, negation, `%` with a possibly negative dividend, `Math.round`/`ceil` and similar set it.
  - Values that may be `-0` are lowered to `i32` only when every use is insensitive to `-0`: comparisons, indexing, integer conversions, or `+`/`-` with a nonzero operand.
  - Conversion back to `f64` (`__floatsidf`, 20-40 cycles) happens only where the value flows into an `f64` slot.
  - This is a proof, never a speculation, so it needs no guard.
- **Advice.** The compiler emits a lint that suggests `i32`/`u32`/`f32` kinds for hot loops whose `number` math stays soft-float.

### 7.9 Async and generators

| Stage | Locals live across a suspension | Resume |
|---|---|---|
| S1c to S3 | Stored boxed in the task, as today | Unchecked typed reload: the frame was written only by typed code. This removes the 1,312 restore guards, measured. The resume switch lists real resume points only. |
| S4 | A typed frame struct (a typed-heap object, descriptor kind `FRAME`) holds only the locals live across the suspension, from the kill tables. Everything else stays in registers. The frame is allocated at the first `await` | `f_resume(ctx, frame)` switches over the real resume points (entry, after each `await`, and their catch/finally targets) |

- The 117-register restore of the WebSocket `open` frame becomes a struct of roughly 10-30 typed fields (est.).
- `Promise<T>` payloads are typed: all resolve sites are verified and native completions are typed by descriptors, so `await` needs no `UNBOX`.
- Generators use the same machinery. `for-of` over a generator calls resume directly without allocating `{value, done}`. The resume value is typed `TNext | undefined`.
- Microtask order, combinator order, rejection order, IteratorClose precedence and the mutex-await rejection stay in the shared runtime scheduler.

### 7.10 Polls and call depth

- **Interrupt word.** Each owner has one interrupt word, an `AtomicU32` in internal RAM. Its bits: cancelled, watchdog expired, worker fatal, host reset. It is set by `ExecutionControl::cancel`, watchdog expiry and worker-group fatal failure, which today are separate (`system.rs:11-36`, `threading.rs:779-784`).
- **Poll.** Native code caches the pointer at entry. A poll is `l32i; l32i; bnez`, 2-3 cycles.
- **Slow path.** `uvm_aot_poll_failed(ctx, fn, pc)` traps with today's exact messages ("application execution cancelled", "application watchdog timeout", or the worker's error).
- **`POLL` placement** is verified (§6.5):
  - every loop back-edge;
  - the entry of every function in a recursive cycle of the RTA call graph, counting indirect calls through their target sets;
  - any function entry or straight-line point where the static poll-free bound (callees included) would otherwise exceed 4,096 instructions.

  The compiler inserts polls and the build host verifies them. "Never silently remove checks from infinite loops" holds, because every loop polls.
- **The interpreter** keeps its per-instruction control check and budget accounting, and treats `POLL` as a no-op. Cancellation is asynchronous, so the only difference between executors is timing.
- **Call depth (32 frames).** For each function, compute the longest call chain from any entry to it, which is unbounded if it is reachable through recursion.
  - Functions whose chain can exceed 31 increment, compare and decrement `ctx->depth`.
  - Functions that can reach such a function only increment and decrement.
  - All other functions do nothing.
  - So the counter is exact wherever it is read, the trap fires at the same call as in the interpreter (which counts every frame), and a program without recursion and with chains of at most 32 pays nothing. Inlining never changes the count, because the rule is about bytecode calls.

### 7.11 Exceptions

- Handler tables, fixed exception segments, `uvm_aot_throw`/`catch`, typed `i8` finally completion kinds and Promise rejection order are unchanged.
- `THROWN` branches to the handler block in the same function, or to the cleanup ladder.
- Decode errors are ordinary catchable throws.

### 7.12 Native bindings, LVGL bindings, events

- **Typed native shims (S3b).** `NATIVE_CALL` with a trusted descriptor becomes a direct call to a generated typed shim, for example:
  - `bool uvm_gpio_read_v1(ctx, slot)`;
  - `i64 uvm_clock_us_v1(ctx)`;
  - the canvas `command` with 12 scalars in registers.

  The shims keep the live checks: ownership, stale generation, GPIO mode and direction, worker access, queue backpressure. Native data results decode field by field into structs. ABI2 libraries are called with argument arrays on the native stack, keeping the one-compare result-kind check.
  - `timer.getMicroseconds()`: 19 µs (measured) → 60-150 cycles (est.).
- **LVGL bindings.**
  - Binding functions are typed entries: `Str` for text, `Bool` for visible and enabled, `f64` for progress and slider, typed UVM37 style values.
  - The flush loop (`lib.rs:3546-3680`) uses one reused dependency scratch, compares text by `Str` pointer then bytes, and formats numbers once.
  - The Progress finite 0..100 check stays, because it is a value rule. The Bool checks become verifier facts, with a debug assertion in checked mode.
- **Widget events, timers and animation frames** enter through typed trampolines. Stale-mount, hidden and disabled rejection stays in the runtime.

### 7.13 Cost by stage (est. unless marked)

| Operation | Today (measured) | after S0 | after S1c | after S2a/S2c | after S3a/S4 |
|---|---|---|---|---|---|
| scalar field read | 37 µs | 25-32 µs | 25-32 µs | 0.05-0.1 µs (pointer once, then 1-2 loads) | 2-6 cycles |
| field write | 35 µs | 25-30 µs | 25-30 µs | 0.05-0.1 µs | 2-4 cycles scalar; 10-16 cycles ref |
| Buffer/string field read | 248 / 292 µs | 150-220 µs | 150-220 µs | 0.2-0.5 µs (slot copy) or 0 (borrowed operand) | same |
| `readInt16LE` | 16 µs | 12-15 µs | 10-14 µs | 7-10 cycles (S2c) | same |
| empty loop step | 8 µs | 0.5-2 µs | 0.3-1 µs | same | 3-6 cycles (`i32`) / 80-150 cycles (`f64`) |
| direct call | ≥40 µs (est.) | 25-35 µs | 20-30 µs | 1-4 µs | 15-40 cycles |
| string constant | 5-12 µs | 0.1-0.2 µs | same | same | 1-2 cycles |
| JSON event (error/delegation) | ≈0.5 s / 3 KiB | same | same | 0.05-0.2 ms (S2b) | same |
| small alloc+free | 5-12 µs | same | same | same | 0.3-1 µs (S5 pools) |

---

## 8. Simulator and interpreter parity

1. **The same compiler, `.uvm`, verifier, heap, descriptors, layout algorithm and kill tables are used by every executor.** The interpreter executes opcodes 65-88 on the same typed-heap objects. Struct semantics are therefore the same code, not a copy.
2. **One runtime function per non-inlined operation:** allocation, quotas, drop, collector, strings, concatenation, number formatting, decode, freeze, panics (kinds and messages in `runtime/src/typed/panic.rs`), natives, scheduler.
   - The only operations with two implementations are the inlined ones: loads and stores, indexing, scalar arithmetic and compares, tag tests, presence bits, string equality fast paths.
   - Each is specified in package-v38 with test vectors that run against both executors.
3. **Checked typed-register mode** is on by default in the simulator and `uvm-runtime`. `--unchecked-types` exists only for interpreter benchmarks. It checks:
   - every register write against its rep: exact scalar kind; `Heap` class in the allowed-class bitset of the static type; nullability rules;
   - every `FIELD_SET`, `SEQ_SET` and resume against the descriptor;
   - every `CAST_CLASS` against its proof set.

   A mismatch traps "typed register violation in `f`@`pc`: expected `T`, found `U` (compiler bug)". Cost: 5-15% of interpreter time (est.). VM firmware runs unchecked (the descriptor-converting stores remain).
4. **Must be identical across executors:**
   - logs, widget snapshots and updates;
   - thrown errors and messages;
   - panic kind, message, function and pc;
   - decode errors (path and byte offset);
   - microtask and timer order;
   - the allocation at which a quota fails (Rule L plus logical sizes);
   - collector results;
   - thread results;
   - `Object.keys`, stringify and display order.
5. **May differ:** timing, cancellation and watchdog observation points, instruction metrics (fixed firmware counts none), physical memory, collector statistics.
6. **Harnesses:**
   - **Differential** (`tests/differential.test.mjs`, new): every fixture and every example with `config.example.ts` runs in (1) the checked interpreter, (2) desktop AOT in fixed shape (`uvm-aot --fixed-shape`: polls, single body), and (3) desktop budgeted AOT. Their observable streams are compared. Instruction counts are compared only between (1) and (3). An i686 desktop leg (`UVM_REQUIRE_I686=1` in CI) exercises the board's 32-bit layouts.
   - **`--typed-debug` desktop build:** `cls` assertion before every raw access, poisoned frees, zero live objects after disposal, collector stress (collect at every allocation), ASan.
   - **Typed fuzzer** (`tools/typed-fuzz.mjs`, from S3a): random classes, interfaces, unions, lists and closures, compared across executors.
   - **Board `--test-mode` runs** compare binary snapshots with the simulator for the reference examples.

---

## 9. Package, fixed image and firmware

### 9.1 UVM38 format

- `PACKAGE_MAGICS` gains `38 → *b"UVMc"` (`lib.rs:665-671`).
- New sections and opcodes as described in §6.
- New spec documents: `docs/spec/package-v38.md` and `docs/spec/aot-abi-v9.md`.
- Earlier minimum-version rules now only describe which features older packages may contain (§11).

### 9.2 Fixed image and statics

- **SFXI descriptor v3 (S0.4).** The constant pool is a sequence of 4-aligned `uvm_str` records, so constants are borrowed from flash and function names become `&'static str`. This must be coordinated with the in-progress SFXI work. The builder still parses the derived image once before publishing it.
- **S2a.** Descriptors, vtable tables, interface tables, panic-free metadata and the layout fingerprint are emitted as LLVM rodata or as Rust statics in the generated `application.rs`, and are passed to the runtime at registration. The typed section is never linked.
- **S5.** Generated Rust statics replace the remaining fixed-image parsing: widgets, resources, fonts, policy, bindings, events, schemas, constants. `Package::from_fixed_*` is then unlinked. This is a mount-time and RAM win; flash is roughly neutral against SFXI.

### 9.3 What fixed firmware stops doing (cumulative)

| Removed | Stage | Measured scale today |
|---|---|---|
| `fast_enabled` dispatch, strict copies reachable only through it | S0.1 | 127.6-131 KB |
| per-instruction `uvm_aot_tick` and checkpoint helpers, instruction counting, per-tick pc validation | S0.3 | 17,404 + 5,768 sites |
| string constant copies at boot and on `CONST`/`MOVE` | S0.4 | 832 + 277 allocations; ≈24.6 KB internal RAM |
| per-call register vector mallocs | S0.5 | every call outside 11-16 registers |
| kind guards, `_strict` bodies, `enter_strict`, `try_get_*`, `register_initialized` | S1c | ≈1.03 MB; 151 + 1,312 + 329 sites |
| property key lookups, shapes, inline caches, dictionary conversion, `__get_property`/`__set_property` frames, class definition functions, `runInitializers` | S2a | 1,379 helper calls; 317,671 B |
| TypeScript JSON tokenizing and the `live.ts` scanners | S2b | 129,555 + 69,090 B |
| array hole checks, boxed element clones, `buffer_op` helpers for reads | S2c | 789 `value_op` + 154 `buffer_op` sites |
| legacy object machinery linked into UVM38 images | S2d | est. 40-150 KB of `uvm_runtime` |
| boxed frames for typed calls, `move`/`const`/`set_number` helpers, depth checks outside recursion | S3a/S3b | 1,543 prepare/finish pairs; 8,534 + 3,037 + 3,635 sites |
| boxed async registers | S4 | up to 117 registers per resume |
| package parsing at mount | S5 | fixed loader ≈21 KB text |

**Kept in fixed firmware:**
- quotas and the container limit;
- bounds, unwrap, key, length, conversion, TDZ, depth (only where §7.10 requires) and rc-overflow panics;
- polls;
- decode errors;
- native ABI and identity checks;
- live resource checks;
- external asset, font and resource length and CRC checks;
- cleanup.

### 9.4 `tools/verify-firmware.mjs` checks (added per stage; profile builds exempt where noted)

| Stage | Check |
|---|---|
| S0.1 | No `uvm_aot_fast_enabled` reference; mount rejects budget ≠ 0 (`tests_fixed_aot.rs`). |
| S0.3 | No `uvm_aot_tick` or `uvm_aot_checkpoint` reference in production and `--test-mode` images. |
| S1c | No `_strict` symbol, `uvm_aot_enter_strict`, `uvm_aot_try_get_*` or `uvm_aot_register_initialized`. |
| S2d | No `uvm_aot_try_property_*`, shape or packed-record symbols; no `__get_property` function in UVM38 packages. |
| S3a | No `uvm_aot_prepare_call`/`finish_call` reference from typed call sites (IR check in `aot/tests`). |
| S5 | No fixed package loader symbols when statics are used. |

---

## 10. Flash and RAM projection (voice assistant)

**Flash.** Cumulative estimates against the measured 1,974,556 B of AOT TypeScript and the 4,155,168 B image. The categories overlap, so the ranges are deliberately wide. Measure with `tools/firmware-size.mjs` after every stage.

| After | AOT TS (est.) | Image (est.) | Basis |
|---|---|---|---|
| today | 1,974,556 (measured) | 4,155,168 (measured) | — |
| S0.1 | −128 KB | ≈4.03 MB | measured dead strict bytes |
| S0.3 | −150-260 KB | ≈3.8-3.9 MB | 23,172 tick and checkpoint sites × ≈10-15 B; the pc store adds about 2 instructions per fallible helper |
| S0.4 | +≈15 KB of flash `Str` headers | — | 833 × 20 B; RAM −≈19-25 KB |
| P | −93.6 KB measured functions, −≈72 KB definition shrink (est.) | ≈3.6-3.75 MB | pruning report |
| S1c | strict copies gone: −0.75-0.9 MB more | ≈2.8-3.0 MB | 1.03 MB upper bound less what S0.1 and P already removed |
| S2a | −0.3-0.45 MB | ≈2.5-2.7 MB | 1,379 property sites at ≈200 B each; definitions 317,671 B → ≈5-20 KB of tables |
| S2b | −190-200 KB, +8-14 KB decoder | ≈2.3-2.5 MB | JSON report |
| S2c, S2d, S3a, S3b, S4 | fast bodies from ≈39 B per bytecode instruction to ≈8-16 B; runtime −40-150 KB | ≈2.1-2.6 MB | helper-site removal |
| end | ≈0.2-0.45 MB | ≈2.1-2.7 MB | — |

The headroom pays for:
- Rust at opt-level 2 (+10-20% of about 687 KB of Rust, est.);
- more LLVM inlining;
- growth without a partition change.

**RAM (est.):**

| Item | Today | After |
|---|---|---|
| Constant strings and function names (internal) | ≈24.6 KB (19,356 + 5,244 B) | 0 (S0.4) |
| Constant `Vec<Value>` (PSRAM) | ≈16 KiB | 0 (S5 statics) |
| 4-`f64` class instance | ≈76 B `Rc<RefCell<Object>>` + 96 B slot vector, two mallocs | 40 B, one malloc |
| 28-field `Call` record | 672 B of slots plus a shape chain | ≈8 + 9×8 + 4 + 15 × (4 or 16) ≈ 150-330 B, no shapes |
| Element size | 24 B per element | `f64` 8, `u8` 1, native ref 4 |
| Call frame | heap `Vec` (24 B per register) | native stack frame, ≈32-200 B; arena only for runtime refs |
| Async frame of WebSocket `open` | ≈2.8 KB (117 × 24 B) | ≈0.1-0.3 KB (S4) |
| Per-register string accounting, Weak registries | per write and per scan | none for UVM38 |

**Risk to watch:** smaller objects now fit under 256 B and land in internal RAM. S5 adds a per-owner internal-RAM budget with PSRAM spill, and Music's minimum free internal RAM is measured after every stage from S2a onward (§13, R5).

---

## 11. AGENTS.md and documentation changes

Quoted text is from AGENTS.md as of 2026-12-11. The stage that lands each edit is in brackets.

### 11.1 New paragraph, inserted before the UVM37 paragraph [S1b; clauses added by later stages are marked]

> UVM38 (`UVMc`) makes the bytecode a verified typed IR; see [package v38](docs/spec/package-v38.md), [AOT ABI v9](docs/spec/aot-abi-v9.md) and the [sound types guide](docs/sound-types.md). The compiler accepts only the sound SilicTS subset (no `any`; `as` only as an upcast or a whole-program-proven downcast; nominal classes; contravariant methods; invariant mutable members; verified predicates; no array holes) and emits every new package as UVM38, with one representation per register, signatures, layouts and class/interface tables. The trusted build host and every safe loader run the typed verifier (`runtime/src/typed/verify.rs`); the simulator and headless runtime execute in checked typed-register mode by default; fixed firmware compiles one guard-free native body per function. `x!`, `a[i]` out of range, a missing non-optional key, `length` growth and failed checked conversions are fatal panics; `at()`, `get()` and `?.` are Option forms that never fail; when presence is proven, `!` emits nothing and `?.` is `.`. [S2a:] Both executors share one typed heap: build-time descriptors, owner-local reference counts, logical-size quotas identical on every host, and collector registration only for layouts that can form cycles; generated code may use only the documented ABI v9 layouts. [S3a:] References are released at verifier-computed kill points in both executors. UVM37 and older packages keep their semantics, the interpreter and the ABI v8 emitter.

### 11.2 Changed sentences

1. [S1b] UVM37 paragraph.
   - Quote: "Every bootstrap GUI package selects it."
   - New: "Every bootstrap GUI package selected it until UVM38, which keeps these records unchanged."
2. [S2a] UVM34 paragraph.
   - Quote: "Preserve layout-kind guards, stable object identity and in-place fallback; assertions never prove a field type."
   - New: "UVM34-37 packed records preserve layout-kind guards, stable object identity and in-place fallback; in UVM38 the build-host typed verifier, never a source assertion, proves every field type, and typed structs have no fallback."
3. [S1b] UVM29 paragraph.
   - Quote: "Non-canvas packages keep their existing versions."
   - New: "Before UVM38, non-canvas packages kept their existing versions."
4. [S1b] UVM28 paragraph.
   - Quote: "Keep non-audio package versions unchanged."
   - New: "Non-audio packages carry no audio sections."
5. [S1b] UVM27 paragraph.
   - Quote: "New bootstrap GUI packages select UVM27; headless remains UVM26."
   - New: "Before UVM38, bootstrap GUI packages selected UVM27 and headless packages UVM26."
6. [S1c] Fixed AOT paragraph.
   - Quote: "Native attachment and live ABI/operand/bounds/budget/cancellation checks remain."
   - New: "Native attachment and live ABI/bounds/cancellation checks remain; fixed firmware mounts only with budget 0, and for UVM38 packages the build-host typed verifier proves operand representations, so no operand-kind check remains."
   - [S0.1 interim wording, replaced at S1c: "Fixed firmware compiles `fast_enabled` as a constant and rejects a nonzero budget at mount; `_strict` code remains only as guard fallback."]
7. [S1c] Fixed AOT paragraph.
   - Quote: "Keep checked-vs-fixed async rejection/finally, scalar guards and lifecycle regressions."
   - New: "Keep checked-vs-fixed async rejection/finally and lifecycle regressions; for UVM38 packages verify-firmware rejects `_strict` bodies and the symbols `uvm_aot_enter_strict`, `uvm_aot_fast_enabled`, `uvm_aot_try_get_*` and `uvm_aot_tick`."
8. [S1c] Native optimization paragraph.
   - Quote: "Native optimization uses [AOT ABI v8](docs/spec/aot-abi-v8.md), retaining guarded scalar field/index results and adding bounded pure numeric call DAGs, packed scalar records, and native generator continuations."
   - New: "UVM38 packages use [AOT ABI v9](docs/spec/aot-abi-v9.md) typed lowering; UVM37 and older packages keep [AOT ABI v8](docs/spec/aot-abi-v8.md), retaining guarded scalar field/index results and adding bounded pure numeric call DAGs, packed scalar records, and native generator continuations."
9. [S1c] Same paragraph.
   - Quote: "Native intermediates may stay unboxed only after an exact runtime-kind guard; failed guards must never replay effects."
   - New: "In UVM38 the build host verifies every register, field, element, call and container representation before LLVM emission, and native code uses verified representations unguarded; a `Dyn` value becomes typed only through an explicit checked operation that both executors perform identically. ABI v8 guards for older packages must never replay effects."
10. [S1c] Same paragraph.
    - Quote: "Scalar kernels are verified effect-free; property kernels must prove the complete accessor fallback and may bypass a frame only for an existing own scalar data slot."
    - New: "In the ABI v8 lowering, scalar kernels are verified effect-free; property kernels must prove the complete accessor fallback and may bypass a frame only for an existing own scalar data slot."
11. [S2a] Same paragraph.
    - Quote: "Compact records preserve Rc identity, logical quotas, bounded shared layouts and in-place dictionary fallback; interface assertions never prove representation."
    - New: "ABI v8 compact records preserve Rc identity, logical quotas, bounded shared layouts and in-place dictionary fallback. UVM38 typed structs keep identity and bounded layouts without fallback; interface members lower through build-time unified offsets, class switches or tables, and `as` is an upcast or a build-host-reproven downcast."
12. [S1c] Same paragraph.
    - Quote: "For both kernel types, retain guard fallback, call-depth limits, exact budget behavior and bounded checkpoints."
    - New: "In the ABI v8 lowering, retain guard fallback, call-depth limits, exact budget behavior and bounded checkpoints; UVM38 code keeps the 32-frame limit (counted only where a chain can exceed it) and verified poll placement."
13. [S1b] Same paragraph.
    - Quote: "Ordinary Array.map retains sparse-array and mutation semantics."
    - New: "UVM38 arrays are dense: no holes, writes past `length` panic, `a[a.length] = v` appends and `length` may only shrink; Array.map keeps its length snapshot and mutation semantics; older packages keep sparse arrays."
14. [S0.3] Same paragraph.
    - Quote: "Verified scalar regions may use native locals/arithmetic and bounded checkpoints (at most 256 completed pure instructions)."
    - New: "Fixed firmware polls one interrupt word at every loop back-edge, at the entry of functions in recursive call cycles and wherever the verified poll-free bound of 4,096 instructions requires, and records failure positions only before fallible helpers; ABI v8 desktop code keeps bounded checkpoints (at most 256 completed pure instructions)."
15. [S1c] Same paragraph.
    - Quote: "Explicit instruction budgets retain the strict per-instruction path and exact failure behavior."
    - New: "Explicit instruction budgets exist only in the interpreter and desktop AOT (a budgeted emission of the same lowering with exact per-instruction charges and failure pcs); fixed firmware runs budget 0 with one native body per function."
16. [S0.3] Same paragraph.
    - Quote: "This supersedes the unconditional native per-instruction tick requirement below."
    - New: "This supersedes the per-instruction tick and exact-charge requirements below for fixed firmware."
17. [S1c] Same paragraph.
    - Quote: "Do not trust source assertions as optimization proofs or expose Rust managed-value layouts to generated code."
    - New: "Trust only build-host-verified typed IR, never TypeScript annotations or assertions, as optimization proofs; generated code may use only the documented AOT ABI v9 context header and typed-heap layouts (`uvm_header`, `uvm_str`, struct offsets, lists, closures, cells, spans), never Rust `Value`, `Rc` or `RefCell` layouts."
18. [S1a] UVM24 paragraph.
    - Quote: "Source assertions never establish numeric representations."
    - New: "Numeric kinds are disjoint from `number`; representations come from verified typed IR, conversions are explicit checked operations (`u8(x)`, `Number(x)`), and `as` never converts between kinds."
19. [S2a] UVM23 paragraph.
    - Quote: "Plain arrays/objects cross as one immutable `Arc` frozen block (`runtime/src/frozen.rs`) that receivers read in place and re-send without copying;"
    - New: "Plain arrays/objects cross as one immutable `Arc` frozen block (`runtime/src/frozen.rs`) that receivers read in place and re-send without copying (UVM38 values freeze in declaration order, so `Frozen<T>` reads are O(1) field-index reads);"
20. [S1c] Bullet.
    - Quote: "Validate packages before execution, retain explicit instruction budgets and bounded allocations, and clean up application resources on reset/disposal."
    - New: "Validate packages before execution (fixed firmware: on the trusted build host), retain bounded allocations and, in the interpreter and desktop AOT, explicit instruction budgets, and clean up application resources on reset/disposal."
21. [S1b] Bullet.
    - Quote: "Fatal VM operand/native traps and resource limits must bypass application catch/finally; do not claim catchable built-in error conformance."
    - New: "Fatal VM operand/native traps, resource limits and UVM38 panics (`!` on a missing value, out-of-range index, missing non-optional key, `length` growth, unproven temporal-dead-zone read, failed checked conversion, unreachable exhaustive-switch arm) must bypass application catch/finally and report the same kind, message, function and pc in every executor; `JSON.parse<T>`/`decode<T>` failures are catchable; do not claim catchable built-in error conformance."
22. [S1b] Bullet.
    - Quote: "fatal depth/budget/type traps still bypass application handlers."
    - New: "fatal depth/budget/panic traps still bypass application handlers."
23. [S2a] UVM13 bullet. After "…retain final reset/disposal/panic cleanup.", insert: "UVM38 class instances, object literals and lists (and, from S3b, closures and cells) live in the typed heap shared by both executors: build-time descriptors, owner-local reference counts, logical-size quota charges identical on every host, and collector registration only for layouts that can form cycles."
24. [S2b] Bullet.
    - Quote: "The executable `@silicts/json` module supplies recoverable bounded parsing without changing the fatal built-in JSON.parse contract."
    - New: "From UVM38, `JSON.parse<T>` and `decode<T>` decode bounded text into declared types through one runtime schema decoder shared by both executors: undeclared fields are skipped without allocation, and missing or wrongly typed fields throw a catchable error; untyped `JSON.parse` is a compile error; older packages keep the fatal built-in contract."
25. [S4] Bullet.
    - Quote: "Async execution owns suspended registers and bounded Promise/timer queues in the runtime."
    - New: "Async execution owns bounded Promise/timer queues and suspended state in the runtime; UVM38 async functions and generators suspend as typed frames holding only values live across the suspension."
26. [S1b] Bullet.
    - Quote: "`compiler/registers.mjs` assigns registers after code generation: only values the AOT always types as dynamic share a register, everything else is renumbered one-to-one, and instructions/pcs never change."
    - New: "`compiler/registers.mjs` assigns registers after code generation: in UVM38 registers share only when they carry the same verified representation (older packages: only values the AOT always types as dynamic share a register; everything else is renumbered one-to-one), and instructions/pcs never change."
27. [S1c] Bullet.
    - Quote: "Keep operation semantics shared with the interpreter in `runtime/src/execution.rs`, with the opaque ABI in `docs/spec/aot-abi-v8.md`."
    - New: "Keep non-inlined operation semantics in runtime functions shared with the interpreter (`runtime/src/execution.rs`, `runtime/src/typed/`), inlined typed semantics in `docs/spec/package-v38.md` with test vectors, and the ABI in `docs/spec/aot-abi-v9.md` (older packages: `docs/spec/aot-abi-v8.md`)."
28. [S1c] Same bullet.
    - Quote: "Preserve exact instruction charges, throw/finally ordering, resource cleanup, and trusted compiled-program identity checks."
    - New: "Preserve exact instruction charges in the interpreter and budgeted desktop AOT, throw/finally ordering, resource cleanup, and trusted compiled-program identity checks."
29. [S1b] GUI format selection paragraph. Insert as its first sentence: "From UVM38 every new package is UVM38; the minimums in this paragraph state which features each older version may contain."
30. [S1b] Current milestone paragraph.
    - Quote: "compile TypeScript and supported JavaScript source libraries with bounded objects/arrays,"
    - New: "compile the sound SilicTS subset of TypeScript (no `any`, upcast-only or whole-program-proven `as`, nominal classes, checked `!` and indexing, dense arrays, typed decode) and JavaScript source libraries with `any`-free declarations, with bounded objects/arrays,"
    - Also insert before "Ordinary library values, class lowering, and Promise reactions select UVM13.": "Since UVM38 every new package is UVM38; the selection rules below describe older packages."
31. [S5] UVM26 paragraph.
    - Quote: "Fixed AOT retains bounded parsing, native ABI/function identity checks, external asset/font/resource integrity, live resource checks and cleanup;"
    - New: "UVM38 fixed AOT parses nothing at mount: the builder emits statics for every table; native ABI/function identity checks, external asset/font/resource integrity, live resource checks and cleanup remain;"

Unchanged on purpose:
- "never silently remove checks from infinite loops" (back-edge polls satisfy it);
- "Keep `.uvm` interpreter execution for the GTK simulator";
- "Never replace native control flow with a bytecode dispatch wrapper";
- the thread, owner and Frozen ownership rules.

### 11.3 Specifications and guides

| Change | Documents |
|---|---|
| **New** | `docs/spec/package-v38.md` (sections, opcodes, rep typing rules, logical sizes, Rule L, panic kinds and messages, inlined-operation test vectors); `docs/spec/aot-abi-v9.md` (context header, object, string, list and closure layouts, calling convention, status, poll and depth contracts, helper list, features word); `docs/sound-types.md` (rules, Option/panic model, smart downcasts, JavaScript deviations: no holes, static spread, optional presence, panics) |
| **Fixed descriptor v3** | `docs/spec/aot-abi-v5.md`: `uvm_str` constant records |
| **Marked as UVM≤37 / legacy** | `docs/spec/aot-abi-v8.md:19-24, 56-61, 69-74`; `docs/spec/aot-abi-v7.md:21-49`; `docs/spec/package-v34.md:53-55`; `docs/object-layout-guide.md:86` |
| **Deferred becomes adopted** | `docs/object-layout-guide.md:101-131` |
| **Updated wording** | `docs/numeric-types.md:65-66` (keep "does not perform a conversion"; add "and is a compile error unless it is an upcast"); `docs/libraries-guide.md:34` ("`as` is an upcast or a whole-program-proven downcast; `!` is a checked unwrap that panics; neither grants native capabilities"); `:71` (panic class) |
| **Matching edits** | `docs/native-async-guide.md:33`; `docs/collections-guide.md:73`; `docs/feature-status.md:24, 30, 79`; `docs/networking-guide.md:119`; `docs/http-client-guide.md:90`; `docs/aot-guide.md:75, 81`; `docs/packed-memory-guide.md:81-84`; `docs/classes-guide.md`; `docs/memory-stability.md`; `docs/thread-guide.md`; `docs/iterators-and-generators.md`; `docs/firmware-guide.md` (verify-firmware checks, budget 0) |

---

## 12. Staged implementation plan

**Rules for every stage:**
1. Each stage lands as its own commit series, passes the related tests (memory note: related tests per phase, the full `npm test` at the end of a sequence), and passes `cargo test --workspace` and `UVM_REQUIRE_LLVM=1 npm run test:aot` where the AOT changes.
2. **Bench gate.** The board bench app (`examples/benchmark/main.ts`, `--test-mode`, ES3C28P, median of 3 rounds of `BENCH` lines) must show no case regressing by more than 3% against the previous stage (memory note: never accept a performance regression).
3. **Size audit.** `tools/firmware-size.mjs` on the voice assistant.
4. **RAM.** `MALLOC_CAP_DEFAULT|MALLOC_CAP_INTERNAL` free at idle, and the minimum during a voice reply and during Music playback.
5. **Voice-assistant metrics.** Owner timer lag during replies (today 100-200 ms) and per-event handling time.
6. Desktop numbers come from `npm run bench:aot` and are never presented as hardware results.

**Effort** figures are rough estimates of engineering weeks.

### S0: no language or format change; fixed firmware and runtime only (≈3 weeks total)

#### S0.1: `fast_enabled` as a build-time constant in fixed firmware [planned item a] (≈2 days)

- **Change:**
  - `uvm-aot --fixed-firmware` passes a fixed flag into `emit_llvm`. The wrapper calls `_fast` directly, so strict copies that no fast code references (58 functions) are no longer linked.
  - The `fixed-aot` runtime cfg makes `fast_enabled()` constant `true`.
  - Mount rejects budget ≠ 0 in fixed builds.
  - The remaining strict copies stay as guard fallback.
- **Files:** `aot/src/lib.rs` (wrapper emission, around `:280`), `aot/src/main.rs`, `runtime/src/execution.rs:56-58`, `runtime/src/aot.rs:613`, `runtime/src/lib.rs` (mount budget check), `tools/verify-firmware.mjs`, `docs/spec/aot-abi-v5.md`, AGENTS.md interim sentence (§11.2 item 6).
- **Tests:**
  - `aot/tests/fixed_firmware.rs`: fixed IR has no `uvm_aot_fast_enabled` call, and the 58 zero-fallback functions have no `_strict` body.
  - `runtime/src/tests_fixed_aot.rs`: budget ≠ 0 is rejected.
  - `tests/fixed-firmware.test.mjs`: symbol check.
- **Measure:** size audit, expecting −127.6 KB (measured dead bytes; realized saving to confirm); bench `direct-call` and `method-call` (one fewer helper call per call).
- **Expected win:** ≈128 KB of flash, a small per-call gain.
- **Rollback:** revert. The desktop and package formats are untouched.

#### S0.2: ADD/EQ operand rule (≈2 days)

- **Change:** `input_candidates` (`aot/src/scalar.rs:442-451`) requires `Number` for ADD, EQ, LT and LE operands only when the other operand is proven numeric by its definition. SUB, MUL, DIV and MOD keep the rule. `read_candidates` (`:518, 574-581`) is aligned.
- **Files:** `aot/src/scalar.rs`.
- **Tests:**
  - `runtime/src/aot_scalar_tests.rs`: `'"' + name + '"'`, `this === fillOwner`, `rule === 'nonzero'` and `motion.context === null` stay on the fast path.
  - `tests/register-allocation.test.mjs`: update the oracle for the changed functions only.
  - `aot/tests/lowering.rs`: guard counts.
- **Measure:** guard count in the voice-assistant IR (24 functions no longer fail at entry, 25 no longer switch); bench `string-equals`; voice-assistant `stringValue`/`numberValue` timing.
- **Expected win:** 49 functions run at fast-path speed (measured count; speed est.).
- **Rollback:** revert.

#### S0.3: Interrupt word and polls instead of ticks; AOT ABI v9 base (≈1 week)

- **Change:**
  - One `AtomicU32` interrupt word per owner, in internal RAM, set by cancel, watchdog, worker fatal failure and host reset.
  - The documented context header (§7.1).
  - Fixed firmware (including `--test-mode`; `--profile` keeps ticks) emits:
    - polls at function entries in recursive cycles and at every bytecode back-edge;
    - a poll every 256 straight-line instructions;
    - a `ctx->function`/`ctx->pc` store before each fallible helper, in place of `uvm_aot_tick`;
    - polls in place of `uvm_aot_checkpoint`.
  - Desktop keeps ticks. `uvm-aot --fixed-shape` emits the firmware shape on the host for tests.
  - The ABI version becomes 9, with feature bit `POLL`.
- **Files:** `runtime/src/system.rs:11-36`, `runtime/src/threading.rs:779-784` (set the bit), `runtime/src/execution.rs:142-163`, `runtime/src/aot.rs` (header, `uvm_aot_poll_failed`), `aot/src/lib.rs` and `aot/src/scalar.rs` (emission), `tools/verify-firmware.mjs`, new `docs/spec/aot-abi-v9.md`.
- **Tests:**
  - A call-free infinite loop is cancelled (desktop fixed-shape, and the board in `--test-mode`).
  - Watchdog expiry and worker-fatal propagation (`threads.test.mjs`, `owner-wakeup-native.test.mjs`).
  - Trap message and pc parity for a failing helper against the interpreter.
  - Budget tests still pass on desktop.
  - `tests/fixed-firmware.test.mjs`: no tick or checkpoint symbols.
- **Measure:** bench `empty-loop` (8 µs → 0.5-2 µs est.) and all cases; size audit (−150-260 KB est.).
- **Expected win:** the largest early speed gain, because today every instruction pays a tick.
- **Rollback:** revert. Fixed-only; the ABI identity check prevents mixing.

#### S0.4: One header-based `Str` (≈1-1.5 weeks)

- **Change:**
  - New `runtime/src/str.rs`, with the `uvm_str` layout of §5.2 and Rust `Str` as a counted thin pointer.
  - `Value::String(Str)`. `CONST` and `MOVE` retain; immortal constants are never copied.
  - `length` is O(1).
  - Equality fast paths.
  - In-place append for uniquely owned `GROWN` strings.
  - SFXI descriptor v3 stores the constant pool as flash records, and function names become `&'static str`. On desktop, constants live in one immortal per-package block.
  - UVM≤37 quota rules are unchanged, with `VALUE_BYTES` pinned to its old per-target value.
- **Files:** `runtime/src/str.rs` (new); `lib.rs` (`Value`); `values.rs`, `execution.rs` (`:613`, `:654-681`); every `Value::String` match (grep: `values*.rs`, `collections.rs`, `regexp*.rs`, `native*.rs`, `network*.rs`, `widgets.rs`, `ui_events.rs`, `frozen.rs`, `protocol.rs`, and others); `aot.rs` (constant helper); the fixed-image writer in `aot/src/main.rs`/`lib.rs` and the fixed loader; `docs/spec/aot-abi-v5.md`. Coordinate with the SFXI work.
- **Tests:**
  - An allocation-counting unit test: string `CONST`, `MOVE` and argument passing allocate nothing.
  - UTF-16 length for ASCII, BMP and astral strings; equality; Map keys; `JSON.stringify`; SSR escaping; LVGL Text binding.
  - Every existing quota test passes with identical numbers (`tests/native-records.test.mjs:126-140` and others).
  - The fixed loader borrows constants (`runtime/src/tests_fixed_aot.rs`).
  - `tests/firmware-memory.test.mjs`.
- **Measure:** bench `string-equals`, `string-switch-6`, `string-concat`, `object-field-read` (key clone gone: 37 → 25-32 µs est.); internal RAM free after boot (+19-25 KB est.).
- **Expected win:** −5-12 µs per string constant, move or key; ≈24.6 KB internal RAM (est.). The simulator benefits too.
- **Rollback:** revert, together with the descriptor v3 bump.

#### S0.5: Frame arena (≈1 week)

- **Change:**
  - One growable register arena per owner replaces the per-call `Vec` in `push_frame`/`finish_call`. The spare-vector mechanism (`lib.rs:101-108`) is removed.
  - Suspension moves the frame into the task as today.
  - The arena's first chunk (≈2 KB) is in internal RAM, the rest in PSRAM. The chunk size is decided by the bench and the RAM gate.
- **Files:** `runtime/src/execution.rs:241-347`, `runtime/src/lib.rs`, `runtime/src/async_state.rs`, `runtime/src/gc.rs` (roots), `runtime/src/threading.rs` (per-owner arena).
- **Tests:** call-depth parity (`tests/native-calls.test.mjs:100-107`), `runtime/src/gc_tests.rs` roots, reset and panic cleanup (`runtime/src/tests.rs`), async and generator suites, `tests/finally.test.mjs`.
- **Measure:** bench `direct-call`, `closure-call`, `method-call` (−5-12 µs per call outside 11-16 registers, est.); Music minimum free internal RAM (no regression).
- **Expected win:** call overhead.
- **Rollback:** revert.

#### S0.6 (optional): interim flash trims (≈3 days)

- **Change:**
  - Resume switches list only real targets (≈93 KB while strict copies exist).
  - Run-once functions (startup, and class definitions called only from startup outside loops, detected from the bytecode call graph) get a single generic copy (≈137-149 KB measured).
- **When to do it:** only if flash blocks P to S1c before S1c lands. S1c and S2a subsume both.
- **Files:** `aot/src/lib.rs`, new `aot/src/once.rs`.
- **Tests:** `aot/tests/lowering.rs` case counts; class and async suites.
- **Measure:** size audit; mount time.
- **Rollback:** revert.

### P: Whole-program type flow and pruning [planned item b] (≈2 weeks)

- **Change:** new `compiler/typeflow.mjs`.
  - **Analysis.** A context-insensitive, field-based type-flow analysis (VTA-style class sets per variable, field, parameter, return and element), solved as a **least fixpoint** together with reachability:
    - roots: startup and every package-table function;
    - `new C` adds C to the instantiated set;
    - each member access on a receiver whose class set contains C marks C's member live, with **getter, setter, method and field read/write tracked separately**;
    - live members make their bodies reachable.
  - **Conservative fallbacks while S1a is not yet enforced:**
    - `any` receivers and casts keep every same-named member of every instantiated class;
    - dynamic keys on possibly-class receivers keep all members;
    - `k in o` keeps both accessor halves;
    - `JSON.stringify` reaching C keeps `C.toJSON`;
    - the compiler's implicit names (`then`, `next`, `return`, `throw`, `toString`, `valueOf`) are ordinary constant-key accesses.
  - **Pruned:** never-instantiated classes (keeping their statics only if used); dead methods and accessors. Fields are pruned only when no enumeration (`Object.keys`, stringify, spread, `for-in`, `console.log`, freeze) can reach instances.
  - **Exported results**, used by S1a (smart downcast proofs), S2a (layouts, interface prefixes, devirtualization, ACYCLIC) and S3a (depth and poll analysis): class sets per site, a call graph with indirect-call target sets, and per-function effect summaries.
- **Files:** `compiler/typeflow.mjs` (new), `compiler/classes.mjs` (skip dead members and classes; generalizes `unusedClassMembers`), `compiler/modules.mjs:182-235` (replace `PURE_CLASSES`/`unusedPureClass*`), `compiler/index.mjs` (wiring), `sdk/thread/bindings.mjs` (drop the opt-in).
- **Tests:** new `tests/typeflow.test.mjs`:
  - a getter-only read keeps the getter and not the setter;
  - compound assignment keeps both;
  - an extracted method keeps the method;
  - a dynamic key keeps all members;
  - a never-instantiated class is pruned;
  - decorator references keep their targets;
  - `Object.keys` and stringify output are unchanged;
  - the 22 Canvas2D `Context` methods and the TLS `Server` class are pruned in the voice-assistant fixture.

  Also: every example compiles and the simulator snapshot tests are unchanged (`tests/integration.test.mjs`, `tests/application.test.mjs`).
- **Measure:** size audit (−93.6 KB measured functions plus ≈72 KB definition shrink, est.; ≈166 KB).
- **Expected win:** flash.
- **Rollback:** a `--no-prune` compiler flag, kept permanently for diagnosis, plus revert.

### S1a: Sound rules as compile errors [planned item c, part 1] (≈2-3 weeks)

- **Change:**
  - `compiler/sound.mjs`: the SilicTS relation pass over every assignability site; the `any`, cast, narrowing, predicate, overload, constructor, hole, thenable, `yield`, kind-disjointness and extraction rules (§4.1). Smart downcasts are proven with P's results.
  - SilicTS lib (`noLib` plus `sdk/lib/silicts.d.ts`). Untyped `JSON.parse` returns `JsonValue` until S2b.
  - `Array.at` (and string and buffer `at`) implemented with existing opcodes.
  - `exactOptionalPropertyTypes`, `noImplicitOverride` and `noImplicitReturns` turned on.
  - Migration of the ≈25 sites and of the SDK `Fields`/`Headers` types.
  - Emitted code for accepted programs is unchanged, except the migrated sites and `at`.
- **Files:** `compiler/sound.mjs` (new), `compiler/index.mjs:62-66` (tsconfig, lib), `compiler/primitives.mjs` (kind disjointness), `compiler/library.mjs` (`at`), `sdk/lib/silicts.d.ts` (new), `sdk/canvas/index.ts`, `sdk/thread/*`, `sdk/http/*`, `examples/music/*`, `examples/wifi-server/*`, `examples/benchmark/main.ts` (`jsonParse` uses `tryParse` plus narrowing until S2b), `docs/sound-types.md`.
- **Tests:**
  - New `tests/sound-types.test.mjs`: the C1-C9 probes and every rule probe from [sound-type-probes/](sound-type-probes/) and [report-holes](evidence/report-holes.md), as rejection fixtures with exact messages, plus acceptance fixtures (sound upcasts, both smart-downcast forms).
  - `tests/native-calls.test.mjs:72-94` and `tests/loose-equality.test.mjs` rewritten as typed code or rejection tests.
  - All example compile tests.
- **Measure:** no codegen change. Confirm with an unchanged bench and size audit.
- **Expected win:** soundness (enabler).
- **Rollback:** revert. The language rules are user-settled, so no permanent escape hatch.

### S1b: UVM38 skeleton, panic and Option opcodes, verifier, checked mode [planned items c part 2, d part 1] (≈3 weeks)

- **Change:**
  - Magic `UVMc`, version 38, emitted for every compile.
  - The type section (§6.1) with feature `TYPED`: reps, signatures, tag sets.
  - `compiler/types.mjs` maps SilicTS types to reps. `FunctionCompiler.register(rep)` (`compiler/index.mjs:1399`) and `registers.mjs` share registers only within a rep.
  - Opcodes `POLL`, `PANIC`, `UNWRAP`, `TAG_TEST`, `BOX`, `UNBOX`, `SEQ_GET`/`SEQ_SET`/`SEQ_AT`, plus `SEQ_OP` length and truncate on legacy arrays, strings and buffers. Legacy heap reads (`__get_property` results, legacy array elements, `await` results) are `Dyn` and get an explicit `UNBOX`.
  - The compiler inserts `POLL`s.
  - `runtime/src/typed/verify.rs` with the checks of §6.5 that apply at this stage, run by the safe loaders and by `uvm-aot`.
  - Interpreter: executes the new opcodes and runs checked typed-register mode by default (`--unchecked-types` for profiling).
  - The AOT accepts UVM38 and lowers the new opcodes. `UNWRAP`, `SEQ_*` and `UNBOX` go through helpers or inline branches to a cold panic; `POLL` becomes an inline poll in fixed firmware and a tick on desktop. The AOT otherwise compiles as in S0.
  - VM firmware runs unchecked and does not link the typed verifier.
- **Files:** `compiler/bytecode.mjs` (`OP` 65-73, 81-84; magic; section writer), `compiler/types.mjs` (new), `compiler/index.mjs`, `compiler/registers.mjs`, `runtime/src/lib.rs` (`PACKAGE_MAGICS`, section loading), `runtime/src/typed/{mod,verify,panic,reps}.rs` (new), `runtime/src/execution.rs` (new opcodes, checked `assign`), `aot/src/ir.rs` and `aot/src/lib.rs` (new opcodes), `docs/spec/package-v38.md`, AGENTS.md (§11.1 and the S1b items).
- **Tests:**
  - New `runtime/src/typed/verify_tests.rs`: negative cases (mismatched register rep, generic opcode on a typed register, bad signature, missing back-edge `POLL`, unproven `CAST_CLASS`).
  - Checked-mode trap on a hand-edited package (type table corrupted) with the exact message.
  - Panic parity, same kind, message, function and pc, across the interpreter, desktop fixed-shape AOT and board `--test-mode`: `x!`, `a[i]` out of range, `a[a.length] = v` append, write past `length`, missing key, `length` growth.
  - `tests/register-allocation.test.mjs` (same-rep sharing).
  - Version assertions updated in package tests (`tests/package-sections.mjs`, `tests/widget-records.test.mjs`, `tests/board-packages.test.mjs` and others).
  - Full `npm test` and `cargo test --workspace` (format change).
- **Measure:** simulator overhead of checked mode (target ≤15%); board bench unchanged within the gate (index panics replace existing bounds checks).
- **Expected win:** correctness and the enabler for S1c.
- **Rollback:** the compiler keeps `--package-version 37` emission until S1c is stable. Runtimes keep loading UVM37.

### S1c: One guard-free native body per function, no strict copies [planned item d, part 2] (≈2 weeks)

- **Change:**
  - The AOT takes reps from the verified table. `scalar.rs` kind inference becomes rep selection plus the integer range proof.
  - Scalars stay in SSA, with flushes only where a generic helper needs a boxed slot. There are no entry, restore or reload guards. Legacy heap reads use explicit `UNBOX`, which is a compare and a cold trap, never a deoptimization.
  - **Fixed firmware:** one body per function. No wrapper, `_strict`, `enter_strict`, `try_get_*` or `register_initialized`. Resume switches list only real resume points. Async restore is an unchecked typed reload.
  - **Desktop:** the unbudgeted typed body plus a budgeted typed body (ticks per instruction, exact charges and failure pcs). The wrapper selects by budget. The size-limit fallback means "no inlining", never a strict twin.
  - Feature `TYPED` in ABI v9.
- **Files:** `aot/src/lib.rs`, `aot/src/scalar.rs`, `aot/src/property.rs` (bridge results become `Dyn`), `aot/src/integer.rs`, `runtime/src/aot.rs` (unchecked reloads; removed exports under `fixed-aot`), `tools/verify-firmware.mjs`, `tools/firmware-thread-stacks.mjs` (one body per level), AGENTS.md S1c items, `docs/spec/aot-abi-v9.md`.
- **Tests:**
  - `aot/tests/fixed_firmware.rs`: single body, no strict symbols.
  - `aot/tests/lowering.rs`: no `guard_fallback` blocks.
  - `runtime/src/aot_scalar_tests.rs` and `aot_property_tests.rs` (kept under `cfg(not(feature = "fixed-aot"))` for ABI v8 packages; new typed tests).
  - New `tests/differential.test.mjs` (3-way plus i686 leg).
  - `tests/thread-stacks.test.mjs:77-125` (recomputed frames).
  - Async, generator and finally suites.
- **Measure:** size audit (−0.75-0.9 MB, est.); full bench; voice-assistant timer lag.
- **Expected win:** flash (the largest single item), every function at fast-path speed, faster async resume, about 2 KB less native stack at depth (est., report-rules).
- **Rollback:** `uvm-aot --legacy-lowering` compiles UVM38 with the ABI v8 emitter, treating the table as hints, until S2a. Then revert only.

### S2a: Typed heap, structs, classes, interfaces, methods [planned item f] (≈4 weeks)

- **Change:**
  - **Runtime:**
    - `runtime/src/typed/{heap,layout,class,desc}.rs`: header, `ObjRef`, owner allocation with logical-size O(1) quotas, drop, descriptor tracing, `ACYCLIC` registration.
    - `Value::Heap`.
    - List objects (runtime access only; native access comes in S2c).
    - Module static structs.
    - Built-in error classes.
    - Generic operations (display, equality, keys, stringify, spread, freeze) via descriptors.
  - **Compiler:**
    - Classes lowered to `STRUCT_NEW` with static descriptors. Undecorated classes have no definition function.
    - Decorated classes get RAM vtables.
    - Object literals become structs using P's layout unification.
    - Interfaces use the §6.4 lowering. `CAST_CLASS` and `CALL_VIRTUAL`/`CALL_IFACE`.
    - `MODULE_GET`/`MODULE_SET` replace module cells.
    - Private fields become slots. Dictionaries become `Dict`.
  - **AOT (references still in slots):**
    - `uvm_aot_heap_ptr` once per definition, inline scalar field access;
    - runtime-ref field helpers with borrowed-operand forms for buffer operations;
    - class-range `instanceof`;
    - per-method dispatch tables;
    - typed calls through the arena frame protocol without lookup.
  - **Fixed builder:** descriptor and table statics; layout fingerprint. Feature `HEAP`.
- **Files:** `runtime/src/typed/*` (new), `runtime/src/lib.rs` (`Value`), `runtime/src/values.rs`, `runtime/src/gc.rs`, `runtime/src/frozen.rs` (descriptor walk), `runtime/src/execution.rs`, `compiler/classes.mjs` (rewrite), `compiler/records.mjs`, `compiler/library.mjs` (no `__get_property` in UVM38), `compiler/typeflow.mjs` (layout unification), `compiler/bytecode.mjs` (`OP` 71-80, 88), `aot/src/lib.rs` and a new `aot/src/heap.rs`, `aot/src/main.rs` (statics), `docs/spec/package-v38.md`, `docs/spec/aot-abi-v9.md`, `docs/classes-guide.md`, `docs/object-layout-guide.md`.
- **Tests:**
  - Class suites (`tests/class-libraries.test.mjs`, `tests/exceptions.test.mjs`, new `tests/typed-heap.test.mjs`): inheritance, override, `super`, accessors, statics, private brands, `instanceof`, `extends Error`.
  - Interfaces with 1, 2 and 5 implementers, including the getter-backed `CanvasRef.current`.
  - Both smart-downcast forms.
  - `Object.keys` and stringify order for literals written in different orders.
  - Optional presence (`in`, `delete`, stringify).
  - Frozen send and receive of structs (`tests/threads.test.mjs`).
  - A collector cycle through struct fields; acyclic layouts untracked (`runtime/src/gc_tests.rs`).
  - Quota numbers identical on x86-64, i686 and the board (`tests/native-records.test.mjs` re-baselined for UVM38 fixtures only).
  - `examples/classes/meter.ts` decorators.
  - An IR assertion: no `__get_property` in UVM38 output.
  - `--typed-debug` layout assertions.
- **Measure:** bench `class-field-read`, `class-field-write`, `object-field-read`, `method-call`, `class-allocation`; voice-assistant `store()` loop (`live.ts:708-724`); size audit; Music minimum internal RAM.
- **Expected win:** scalar field 37 µs → 0.05-0.1 µs; ref field 248/292 µs → 0.2-0.5 µs or 0 when borrowed; method call ≥40 µs → 1-4 µs; one malloc per object; definitions (317,671 B) become tables (all est.).
- **Rollback:** `--legacy-objects` (objects lowered as `Dyn` legacy objects inside UVM38) is kept until S2c lands, then deleted.

### S2b: Typed JSON decode [planned item e] (≈2 weeks)

- **Change:**
  - `compiler/json-schema.mjs`: constant tag 10 schemas; `VALUE_OP` 209 (`JSON.parse<T>`, catchable `SyntaxError` with `$.path` and byte offset) and 210 (`decode<T>`, Result form with codes `syntax`, `missing`, `kind`, `range`, `variant`, `duplicate`, `limit`).
  - `runtime/src/typed/decode.rs`: one forward pass; keys matched as bytes; undeclared members skipped without allocation; integer kinds parsed exactly; Base64 decoded into Bytes; tagged unions in one pass when the discriminant comes first, otherwise via spans. The sink is typed-heap structs and lists, so there is one sink. All-or-nothing.
  - Firmware feature `json-decode`, selected only when reachable.
  - `@silicts/json`: `tryParse` becomes `decode<JsonValue>`, and the 130 KB `Parser` is removed.
  - `live.ts` moves to `decode<ServerEvent>`. The `quickAudio` path stays until a board A/B shows the Base64 decode path is no slower.
  - wifi-server keeps its extra-key rejection with `unknownFields: 'reject'`.
- **Files:** `compiler/json-schema.mjs` (new), `compiler/library.mjs:584`, `compiler/bytecode.mjs` (tag 10), `runtime/src/typed/decode.rs` (new), `runtime/src/lib.rs` (tag 10 loading), `tools/firmware-features.mjs` (feature), `sdk/json/*`, `sdk/http/*` (`json<T>()` after the hidden-schema extension; v1: compile error for generic T), `examples/voice-assistant/live.ts`, `examples/wifi-server/*`, `examples/benchmark/main.ts` (`JSON.parse<Device>`).
- **Tests:**
  - New `tests/json-decode.test.mjs` matrix: missing, kind, range, variant, duplicate, every limit, escapes and lone surrogates, unknown-member skip, discriminant not first, Base64 with `\/`, nested objects, arrays, `Record`, optional vs null.
  - `tests/json.test.mjs`, `tests/json-aot.test.mjs` and `tests/json-fixtures.mjs` updated.
  - Parity across interpreter, AOT and board.
  - Voice-assistant event decoding fixtures.
- **Measure:** bench `json-parse`; voice-assistant per-event time and timer lag during replies.
- **Expected win:** about 0.5 s per 3 KiB → 0.05-0.2 ms per event (est.); −190-200 KB flash (est.). S2b may move ahead of S2a if voice-assistant parsing is the blocker; it would then decode into legacy objects with a second sink.
- **Rollback:** revert. `live.ts` keeps its scanners until the A/B result.

### S2c: Native lists, bytes, strings, loops [planned item f] (≈3 weeks)

- **Change:**
  - `List(K)` native access: span helper hoisted, inline element loads and stores, `push` via helper, append at `length`, truncation.
  - Bounds-check elimination by loop-condition dominance plus builder effect summaries.
  - `for-of` becomes an index loop. `Array.map` and the other higher-order operations become typed loops with inlined literal callbacks.
  - Bytes spans with inline `readInt*`/`writeInt*`/indexing and borrowed-operand copy and fill.
  - `STR_OP` (`concat_n`, `append`, `eq`, `len`, `code_at`, `slice`) and `STR_SWITCH`.
  - Integer kinds for SDK loop state (`sdk/websocket`, `sdk/json` remnants). Feature `SEQ`.
- **Files:** `aot/src/heap.rs` and a new `aot/src/seq.rs`, `aot/src/integer.rs` (`-0` bit), `runtime/src/typed/{list,seq}.rs`, `runtime/src/buffers.rs` (spans, panic forms), `runtime/src/str.rs`, `compiler/library.mjs:397-412, 589`, `compiler/buffers.mjs`, `compiler/iterators.mjs`.
- **Tests:**
  - Array semantics: append at length, out-of-range panic, truncation, no holes.
  - `Array.map` mutation and snapshot (`tests/collections-aot.test.mjs`).
  - Packed arrays (`tests/packed-memory.test.mjs`).
  - Buffer view aliasing (`tests/native-buffers.test.mjs`).
  - IR tests: no bounds check in mutation-free counted loops; a bound reload after a `push` in the body.
  - String switch and concatenation parity; `-0` cases (`Object.is(x, -0)` after `0 * -1`).
- **Measure:** bench `array-index-read`, `array-index-write`, `array-for-of`, `array-push-pop`, `buffer-index-read`, `buffer-readInt16LE`, `string-*`; voice-assistant audio path (`live.ts:682-724`).
- **Expected win:** element access 6-10 cycles plus the arithmetic; `readInt16LE` 16 µs → 7-10 cycles; audio paths memcpy-bound (est.).
- **Rollback:** revert. Lists keep the S2a helper access.

### S2d: Gate legacy machinery out of UVM38 fixed firmware (≈3 days)

- **Change:** a runtime feature `legacy-objects` (shapes, packed records, prototype chains, property kernels and bridges, `uvm_aot_try_property_*`, ABI v8 helpers). The builder disables it for UVM38 packages. Dictionary storage stays for `Dict`.
- **Files:** `runtime/Cargo.toml`, `runtime/src/{object_shapes,record_layout,async_execution,aot}.rs` (cfg), `tools/firmware-features.mjs`, `tools/firmware-package-policy.mjs`, `tools/verify-firmware.mjs`.
- **Tests:** fixed builds of every example link and run their `--test-mode` smoke tests; verify-firmware symbol checks; desktop and VM keep all features.
- **Measure:** size audit of `uvm_runtime` (−40-150 KB, est.).
- **Rollback:** re-enable the feature.

### S3a: Native calling convention, SSA references, Rule L [planned item f] (≈3-4 weeks)

- **Change:**
  - Native refs move from slots to SSA: inline sign-tested retain and release; +0 borrowed parameters; owned results; transfers at last use; per-function cleanup ladders shared by `THROWN` and `TRAP`.
  - Typed `fastcc` calls with arguments in registers. The status convention is decided by bench (`ctx->status` vs `{i32, T}`). Callers fill default parameters.
  - Static depth rule (§7.10). Typed-section flag `LIFETIME_KILL`: `liveness.rs` kill tables applied by the interpreter and native code.
  - String constants as flash addresses.
  - The arena holds only runtime refs and `Dyn`.
  - Stack planner update. ABI feature `SSA_REFS`.
- **Files:** `aot/src/lib.rs` and a new `aot/src/calls.rs` and `aot/src/refs.rs`, `runtime/src/typed/{liveness,heap}.rs`, `runtime/src/execution.rs` (kill application), `runtime/src/aot.rs`, `tools/firmware-thread-stacks.mjs`, `docs/spec/package-v38.md` (Rule L), `docs/spec/aot-abi-v9.md`.
- **Tests:**
  - **Leaks:** `--typed-debug` checks zero live objects after disposal for every fixture; ASan leg.
  - **Release paths:** throw and panic release paths.
  - **Quota and collection parity:** the same allocation index fails in the interpreter and the AOT (new `tests/quota-parity.test.mjs`); collector stress mode.
  - **Depth:** depth-32 parity with recursion, mutual recursion through closures, and deep non-recursive chains.
  - **Other:** typed fuzzer (`tools/typed-fuzz.mjs`); `tests/thread-stacks.test.mjs`.
- **Measure:** bench `direct-call`, `method-call`, `class-field-*`, `class-allocation`, `string-*`; native stack high-water mark; size audit.
- **Expected win:** call 15-40 cycles; field access 2-6 cycles; no `move`/`const`/`set_number`/`prepare_call` helpers on typed paths (est.).
- **Rollback:** clear `LIFETIME_KILL` and use the S2 emitter (slot-held references). Both are kept for one release.

### S3b: Typed closures, cells, callbacks, native shims, LVGL bindings [planned item f] (≈2-3 weeks)

- **Change:**
  - `CLOSURE_NEW` with typed captures; immutable captures copied in; cells for mutated captures; static closures for capture-free functions (immortal, no allocation).
  - Typed entry trampolines for timers, animation frames, events, GPIO, `onData` and Promise reactions.
  - Typed native shims generated per trusted descriptor; direct ABI2 calls.
  - Typed LVGL binding entries and a flush loop without `display()` allocation.
  - ABI feature `CLOSURES`.
- **Files:** `compiler/async.mjs`, `compiler/index.mjs`, `compiler/callback-contracts.mjs`, `runtime/src/typed/closure.rs`, `runtime/src/{native,native_async,ui_events,widgets}.rs`, `runtime/src/lib.rs:3546-3690`, `tools/bindgen.mjs`, `aot/src/calls.rs`.
- **Tests:** closures with captured `let` (per-iteration capture); typed callbacks (timer, UI, GPIO, `onData`); `tests/native-calls.test.mjs`, `tests/native-widgets.test.mjs`, `tests/reactive_widgets.test.mjs`; binding refresh parity; canvas throughput (`tests/canvas-native.test.mjs`).
- **Measure:** bench `closure-call`; `timer.getMicroseconds` microbench (19 µs → 60-150 cycles est.); widget binding refresh time on the board.
- **Rollback:** revert. Closures fall back to the S3a slot form.

### S4: Typed async and generator frames [planned item f] (≈2-3 weeks)

- **Change:**
  - Frame structs holding only values live across a suspension; resume over real points.
  - Typed `Promise<T>` payloads, so `await` has no `UNBOX`.
  - Generator `for-of` without `IteratorResult` allocation.
  - Feature `FRAMES`. UVM38 is frozen at the end of this stage.
- **Files:** `compiler/async.mjs`, `compiler/generators.mjs`, `runtime/src/{async_state,async_execution,promise_execution,generator_state,generator_execution}.rs`, `aot/src/lib.rs` and a new `aot/src/frames.rs`.
- **Tests:** async ordering; `finally` across `await`; cancel while suspended; generator `return`/`throw`/IteratorClose precedence; microtask order parity (`tests/async*.test.mjs`, `tests/iterator-generators*.test.mjs`, `tests/labelled-async-loops*.test.mjs`).
- **Measure:** voice-assistant event loop and WebSocket write path; RAM per suspended task.
- **Expected win:** no boxing per resume (77-117 registers in `open`, `reply`, `talk`); task RAM 2.8 KB → 0.1-0.3 KB (est.).
- **Rollback:** clear `FRAMES` and use the boxed-task form.

### S5: Measured refinements [planned item f] (ongoing; each item gated separately)

- **Generated statics** replace fixed-image parsing; nothing is parsed at mount (AGENTS.md §11.2 item 31).
- **Per-owner size-class pools** with an internal-RAM budget and PSRAM spill: small alloc+free from 5-12 µs to 0.3-1 µs (est.). This also decides the RAM-vs-flash knob.
- **Escape analysis**, so non-escaping structs live on the native stack.
- **Wider borrow inference** for field borrows, behind collector stress.
- **`StrEnum`** for literal unions.
- **Promotions**, each only if the bench shows it hot:
  - Bytes as a native ref;
  - typed `Map`/`Set`/`Dict` specializations;
  - same-layout frozen arenas.
- **Rust opt-level 2.**
- **32 KB instruction-cache trial** (costs 16 KB of internal RAM).
- **Panic sites symbolized on the host** to save flash.

Each item has its own tests, bench gate and rollback (a builder option until accepted).

### Stage order rationale

- **S0** attacks the costs that dominate every operation today (ticks, string clones, frame mallocs, always-failing guards) with no language risk, and it helps legacy packages and the simulator.
- **P and S1a** are compile-time only.
- **S1b and S1c** buy most of the flash and every function's fast path.
- **S2a, S2b and S2c** remove the hottest measured costs (37 µs and 248/292 µs field reads, 0.5 s JSON events, 16 µs buffer reads) while references stay in shared slots, so parity holds by construction.
- **S3a** comes after that, the riskiest piece: native reference counting with Rule L.
- **S4 and S5** finish coverage and memory.

---

## 13. Risks and mitigations

| # | Risk | Mitigation |
|---|---|---|
| R1 | A remaining type hole or a verifier or AOT bug makes native code read a wrong offset: memory corruption, not just a wrong value | <ul><li>An independent bytecode verifier on the build host and in safe loaders</li><li>Checked mode by default in the simulator</li><li>Explicit `UNBOX` at every `Dyn` boundary, so a hole becomes a trap in both executors</li><li>`--typed-debug` `cls` assertions</li><li>i686 leg, differential harness, typed fuzzer</li><li>C1-C9 fixtures</li></ul> |
| R2 | Compiler complexity: the relation pass, type flow, layouts, monomorphization | <ul><li>P and S1a land before any representation change</li><li>Explicit rejections with fix-its</li><li>Analysis results reused across pruning, downcasts, layouts and polls</li></ul> |
| R3 | Rule L liveness bug: native code frees before a use (use-after-free) | <ul><li>One liveness implementation shared by both executors</li><li>`--typed-debug` poisons freed objects</li><li>The interpreter, with the same kills, fails the same way in checked tests</li><li>Collector stress</li><li>Rollback flag `LIFETIME_KILL`</li></ul> |
| R4 | Reference-count bugs and leaks in S3a | <ul><li>+0 parameters only at first (a pattern proven in Swift)</li><li>Zero-live-object check after every test</li><li>ASan</li><li>Cleanup ladders generated, not hand-written</li></ul> |
| R5 | Smaller objects move into scarce internal RAM (Music minimum free 363-851 B) | <ul><li>RAM gate after every stage from S2a</li><li>The S5 per-owner budget can be pulled forward</li><li>An `uvm_rt_alloc` placement hook exists from S2a</li></ul> |
| R6 | Xtensa backend quality: struct returns, window spills, soft-float call density | <ul><li>S3a benchmarks both status conventions</li><li>Small methods and getters inlined</li><li>LLVM `-O2` kept</li></ul> |
| R7 | Soft-float `number` dominates numeric loops | <ul><li>`i32` proofs with the `-0` bit</li><li>A lint for kinds in hot loops</li><li>Bench reports per type</li></ul> |
| R8 | Cancellation latency with fewer polls | <ul><li>Verified 4,096-instruction bound</li><li>Polls on every back-edge and in recursive cycles</li><li>A call-free infinite-loop test on the board</li></ul> |
| R9 | Interpreter/AOT drift in inlined operations | <ul><li>Test vectors in package-v38 run against both executors</li><li>Differential harness</li></ul> |
| R10 | JavaScript deviations surprise users: no holes, static spread, panics, presence semantics | <ul><li>Compile errors wherever possible</li><li>`docs/sound-types.md`</li><li>The same behaviour in simulator and board</li></ul> |
| R11 | Conflict with the in-progress SFXI work | <ul><li>Land after it</li><li>Extend its descriptor (v3 constants, S2a tables)</li><li>Keep its rule that the builder parses the derived image once</li></ul> |
| R12 | Two object models during migration grow `uvm_runtime` | <ul><li>S2d gates the legacy machinery out of UVM38 fixed images</li><li>Measure `uvm_runtime` per stage</li></ul> |
| R13 | Monomorphization bloat | <ul><li>One instance for all native refs and one for all runtime refs</li><li>Cap of 16 rep instances with a compile error</li><li>Flash tracked per stage</li></ul> |
| R14 | 64-bit desktop hides 32-bit layout bugs | <ul><li>Layouts parameterized by pointer size</li><li>i686 leg</li><li>Layout unit tests per data layout</li></ul> |
| R15 | Estimates are wrong (PSRAM misses, spills) | <ul><li>Every stage has a board bench gate</li><li>No wins claimed before measurement (AGENTS)</li></ul> |
| R16 | UVM38 quota semantics (per object, logical sizes) differ from UVM≤37 | <ul><li>Version-gated</li><li>Old packages keep legacy numbers (`VALUE_BYTES` pinned)</li><li>Boundary tests</li></ul> |

---

## 14. Open decisions for the user

1. **Flash vs RAM order.** The brief says flash before RAM; the memory note says RAM before flash. This affects only the S5 knobs: internal-RAM budget, I-cache size, panic-site table placement.
2. **The 1,024 live-container limit** for UVM38 typed structs and lists: keep it (proposed, for identical behaviour), or raise it now that a struct costs one small allocation.
3. **JSON decode defaults** (report-json):
   - duplicate declared keys are an error;
   - a number overflowing to ±Infinity in a `number` field is a `range` error;
   - closed unions return `variant` for unknown event types;
   - missing and null stay distinct, as in TypeScript.

   All are proposed; please confirm.
4. **Panic messages** include the index and length, or the key (proposed: yes, bounded to 128 B).
5. **Static spread** copies only declared fields (proposed: yes, documented as a deviation).
