<!-- SilicTS planning document. Project license not selected. -->

# Strict typing study: rules, guards removable and flash per rule

> Provenance: rendered on 2026-12-11 from the session scratchpad file `sound-types/report-rules.json` (an investigator report of the strict-typing study, 2026-12-11 night). Text is unchanged; only the JSON structure became headings. "measured" flags are the investigator's own. Line numbers refer to commit 448b9fda5 plus the phase-1 edits of that night. `<scratch>/...` names a file in the temporary session folder; such files are evidence not preserved unless [README.md](../README.md) lists a copy.

Used by: the rule set in [sound-types-study.md](../sound-types-study.md), design §4.1, stage S1a, the S1c flash estimate.

## Summary

I made no repository edits. All scratch work is in `<scratch>/sound-types/` (classify.py, savings.py, count.mjs, app_nm.txt, app_sections.txt, frames.txt).

MEASURED, from the existing voice-assistant artifacts (Xtensa nm, size and objdump from .cache/esp; the IR scanned with Python):
- Linked firmware map (build/uvm_firmware.map): sections ending in _strict total 949,491 B, _fast 906,383 B, wrappers and single-copy functions 118,682 B. That is 1.97 MB, which matches the brief.
- application.o: 2,021,460 B of compiled TypeScript (.text 1,865,888, .rodata 96,180, .literal 59,392).
  - 225 functions are compiled twice. 172 have a separate _strict symbol. In the other 53, LLVM inlined the strict copy into the wrapper. 52 functions are compiled once, generic only.
  - Strict code is 1,044,622 B, counting the inlined copies. Fast code is 934,191 B.
- 167 fast copies can reach their strict copy and 58 cannot. Those 58 strict copies (130,992 B) are reachable only through the uvm_aot_fast_enabled branch in the wrapper. That branch is dead in firmware: firmware always uses budget 0 (platforms/esp32s3/src/lib.rs:1539-1541, threading.rs:1362/1588).
- Ways from fast code into strict code, counted in application.ll:
  - Parameter guards at entry: 151 sites in 94 functions.
  - Guards when an async function resumes: 1,312 sites in 51 functions. All 341 number-to-u32 exactness checks are here.
  - Re-checks after a property read: 303 sites in 109 functions.
  - Re-checks after a buffer read: 26 sites in 9 functions.
  - Call-depth fallback: 0, because this app has no scalar kernels.
- Each strict copy has a resume switch with a case for every instruction position (26,266 cases in total). The fast copies need only 2,467 resume targets. Strict .rodata is jump tables: 84,800 B, plus 7,868 B inlined into wrappers. Function 88's strict .rodata is 1,434 four-byte entries, each pointing into its own code.
- Stack frames: every strict copy and every wrapper is 32 B. Fast copies average 82.5 B (largest 240 B).

ARCHITECTURE (inferred design): The way to square 'do not trust source assertions' with the user's decisions is to trust verified, typed bytecode, not TypeScript annotations.
- The compiler writes a typed register and signature table into the package.
- The trusted build host checks that table against the bytecode, the way a WebAssembly validator would, before generating native code.
- The device never reads the table; it is removed from the fixed image.
- The interpreter ignores the table and keeps its own per-instruction checks.
- Every check at a boundary is an explicit bytecode instruction, so the interpreter and the AOT both run it: unwrap with `!`, index out of range, typed JSON decode, checked numeric conversions, typeof/instanceof tests.
- Each function is compiled once in firmware, either as typed native code or as generic helper calls. There is no switching between copies at run time.
- What stays, because none of these is a type guard: the 32-frame call limit, checkpoints for cancellation and the watchdog, exception and finally edges, async/generator resume switches over real resume points only, bounds checks (they become panics), checked conversions, quotas, and per-layout lookup for structurally typed receivers.

DECISIONS:
- The panic form (`!`, `arr[i]`, `rec[key]`, array destructuring) is a fatal trap, consistent with AGENTS.md:55 and :59. It bypasses catch/finally and needs no exception edge.
- The Option form is `at`/`get`/`find`/optional properties/index signatures whose value type includes undefined.
- A failed typed JSON decode is a catchable throw, like a Rust Result.

GAPS: TypeScript's own type rules have holes that each need a compile-time rule, or removing the guards is unsound:
- `any` from lib.d.ts files and from JavaScript sources.
- Method parameters checked in both directions.
- Writable arrays and properties accepting wider types.
- Optional properties introduced through width subtyping.
- Narrowing of mutable property paths that survives a call.
- Constructors that use `this` before all fields are set.
- Array holes.
- User-written type predicates, overload implementations, and a generator's first resume value.

STAGED PLAN (inputs measured; savings are upper bounds, inferred until rebuilt):
- S1, budget made a compile-time constant in fixed firmware: about 131-138 KB.
- S1b, functions whose only way into strict is the resume guard: 12.6 KB.
- S2, resume switches cut down to real targets: about 93 KB while strict copies exist; about 15-17 KB stays afterwards.
- S3, run-once class definition functions get one generic copy: 138.5 KB.
- S4, language rules plus typed table plus build-host checker: no flash effect.
- S5, removing guards by kind: entry 166.8 KB, property 504.2 KB, buffer 48.9 KB.
- Total: about 1.0 MB, roughly 51% of the 1.97 MB of compiled TypeScript.

Speed was not measured. The 17,404 `uvm_aot_tick` calls in fast code are runtime support that sound types alone do not remove.

## Items

### 1. (1) AGENTS.md:29 native-optimization paragraph

**Today.** AGENTS.md:29 quotes: 'retaining guarded scalar field/index results'; 'Native intermediates may stay unboxed only after an exact runtime-kind guard; failed guards must never replay effects.'; 'interface assertions never prove representation'; 'For both kernel types, retain guard fallback, call-depth limits, exact budget behavior and bounded checkpoints.'; 'Ordinary Array.map retains sparse-array and mutation semantics.'; 'Explicit instruction budgets retain the strict per-instruction path and exact failure behavior.'; 'Do not trust source assertions as optimization proofs or expose Rust managed-value layouts to generated code.' The AOT applies this: scalar.rs:500-505 'Source annotations are never trusted'. Kinds are inferred from bytecode, and a failed guard calls _strict (scalar.rs:1624).

**Proposal.** Replace with: 'Native representations come from compiler-emitted register/signature types that the trusted build host re-verifies over the bytecode before LLVM emission. A verified type is a proof; a TypeScript annotation is not, and `as` compiles only as a sound upcast. Fixed firmware compiles each function once (typed native or generic helper code) with no runtime kind guards, _strict copies or strict continuation. Keep the 32-frame limit, bounded checkpoints, cancellation/watchdog observation, binary64/f32/integer semantics, effect order, exceptions, cleanup and PSRAM-safe atomics. Explicit instruction budgets are an interpreter/desktop feature; fixed firmware is unlimited-only. Arrays have no holes; Array.map keeps the length snapshot and mutation semantics.' Keep 'never expose Rust managed-value layouts'. Keep 'failed guards must never replay effects' only for the desktop dual path while it exists.

**Impact.** Rule prerequisite for every guard-removal stage below. No code-size effect by itself.

### 2. (1) AGENTS.md:31 and docs/numeric-types.md:65-66, numeric representation

**Today.** AGENTS.md:31 'Source assertions never establish numeric representations.' docs/numeric-types.md:65-66 'A type assertion such as `value as u32` does not perform a conversion and cannot grant a numeric representation.' The compiler already rejects numeric casts: compiler/primitives.mjs:212-215 ('Type assertions do not convert native numbers; use the global numeric constructor').

**Proposal.** Reword to: 'Numeric kinds are established by declared types plus explicit checked conversions (u8(x), Number(x)) and are verified in the typed register table; `as` between numeric kinds remains a compile error; integer conversions stay checked bytecode executed by both interpreter and AOT.' Keep the first half of the numeric-types sentence (no conversion by `as`).

**Impact.** Allows the AOT to keep u8..u64/f32/number values unboxed without try_get guards.

### 3. (1) Packed records and layout guards (AGENTS.md:9, package-v34.md:53-55, aot-abi-v6.md:13-15, aot-abi-v8.md:19-24)

**Today.** AGENTS.md:9 'Preserve layout-kind guards, stable object identity and in-place fallback; assertions never prove a field type.' package-v34.md:53-55 'Every field store validates its actual runtime kind; structural or incompatible changes fall back in place while preserving aliases.' aot-abi-v6.md:14-15 'An interface or type assertion does not prove that a field has a fixed numeric representation.' aot-abi-v8.md:19-24 'Packed records use checked own-field slots and actual kind guards ... A completed generic read whose kind guard fails resumes at the next unexecuted instruction, never repeats the read'.

**Proposal.** Field kinds come from verified declared field types, and getters have verified return types. Remove read-side kind guards and post-read strict continuation for fixed firmware. Store-side kind validation stays in the interpreter and safe loaders, unreachable for verified packages. The in-place dictionary fallback stays only for layout changes, such as index-signature records or prototype change; that is representation dispatch, not a type guard. Keep stable Rc identity, quotas and bounded layouts. Replace 'assertions never prove a field type' with 'only verified types prove a field type; `as` cannot narrow'.

**Impact.** Enables S5b (the 109 functions with property-read reloads).

### 4. (1) Fixed AOT paragraph AGENTS.md:25 and aot-abi-v5.md fixed descriptor

**Today.** AGENTS.md:25 (working tree; another agent is editing it) says 'Native attachment and live ABI/operand/bounds/budget/cancellation checks remain.' and 'Keep checked-vs-fixed async rejection/finally, scalar guards and lifecycle regressions.' aot-abi-v5.md:148 says scalar guard misses 'still select the generic compiled function'. LLVM emission takes no fixed flag: aot/src/lib.rs:143 emit_llvm(program, triple). The fixed mount check is runtime/src/lib.rs:3065-3070.

**Proposal.** Change to: '...live ABI/bounds/cancellation checks remain; the budget is fixed at 0 and mount rejects any other value; operand-kind checks are replaced by build-host verified types. Keep checked-vs-fixed async rejection/finally and lifecycle regressions; verify-firmware checks that no _strict function, uvm_aot_enter_strict, uvm_aot_fast_enabled or uvm_aot_try_get_* is linked.' Pass a fixed flag into emit_llvm.

**Impact.** Gate for S1 and S6.

### 5. (1) Explicit instruction budgets (AGENTS.md:51, aot-abi-v7.md:47-49, aot-abi-v8.md:73-74, aot-abi-v6.md:71-72, packed-memory-guide.md:81-84, object-layout-guide.md:86)

**Today.** AGENTS.md:51 'retain explicit instruction budgets and bounded allocations'. aot-abi-v7.md:48-49 'Explicit instruction budgets select the original strict path.' aot-abi-v8.md:73-74 'An explicit instruction budget disables fused kernel execution'. runtime/src/execution.rs:56-58 fast_enabled() = budget == 0. execution.rs:73-76 checkpoint traps when budget != 0. runtime/src/lib.rs:96 DEFAULT_BUDGET = 0. Firmware always passes DEFAULT_BUDGET (platforms/esp32s3/src/lib.rs:1539-1541); workers inherit it (runtime/src/threading.rs:1362, 1588, 1620).

**Proposal.** State that budgets are supported by the interpreter and desktop AOT only. Fixed firmware is unlimited, and the fixed-aot cfg makes fast_enabled a constant. Desktop either keeps dual emission (Option A) or gains exact budget traps in fast code (item 'desktop budgets').

**Impact.** Makes S1 a zero-semantic-change step for firmware.

### 6. (1) Fatal traps and JSON contract (AGENTS.md:55, :59, :61; collections-guide.md:73; feature-status.md:79; http-client-guide.md:90; networking-guide.md:119)

**Today.** AGENTS.md:55 'Fatal VM operand/native traps and resource limits must bypass application catch/finally; do not claim catchable built-in error conformance.' AGENTS.md:59 'fatal depth/budget/type traps still bypass application handlers.' AGENTS.md:61 '...recoverable bounded parsing without changing the fatal built-in JSON.parse contract.' Built-in JSON.parse lowers to value op 129 (compiler/library.mjs:584).

**Proposal.** Add a panic class to :55 and :59. Unwrap (`!`), index out of range or hole, missing index-signature key, uninitialized (TDZ) read and failed checked conversion are fatal panics, like Rust with panic=abort: they bypass catch/finally, report function/pc and pending instruction count, and need no exception edge. Replace :61: from the next package version, JSON.parse&lt;T> (and http json&lt;T>(), tryParse&lt;T>) decodes into T and throws a catchable decode error with a JSON path; resource-limit overruns stay as today; untyped JSON.parse returns JsonValue, never any; older packages keep the fatal built-in contract.

**Impact.** Makes the boundary semantics identical in interpreter and AOT. Panics are cheap: compare plus a branch to a cold block, with no flush of dirty native locals because the frame is discarded.

### 7. (1) Language docs that describe erased assertions and `any`

**Today.** docs/libraries-guide.md:34 'Type assertions, `satisfies`, and non-null assertions erase; they do not validate values or grant native capabilities.' feature-status.md:30 'Checked and erased; assertions do not validate runtime values'. feature-status.md:24 says the deferred design makes 'no change to current `any`, assertions or dynamic fallback'. object-layout-guide.md:101-131 is a 'Deferred' section; :123-126 say 'This is not a decision to remove `any`, break existing programs, or change the current packed-record fallback behavior.' native-library-milestone.md:40 says the same. AGENTS.md:83 'compile TypeScript and supported JavaScript source libraries'. compiler/index.mjs:62 sets strict: true, allowJs and checkJs, without noUncheckedIndexedAccess or exactOptionalPropertyTypes. The compiler checks casts only for native handles (compiler/library.mjs:64-71) and numeric kinds (compiler/primitives.mjs:212-215).

**Proposal.** Mark the deferred design as adopted. Document the sound subset: no `any` from any source; `as` is a compile error unless it is a sound upcast; `!` is a checked unwrap panic; `!:` and `let x!:` are compile errors unless proven assigned; the index panic and Option mapping; typed decode. JavaScript libraries need typed declarations without any.

**Impact.** Documentation must say these are now restrictions; per AGENTS.md:50, unsupported syntax is rejected explicitly.

### 8. (1) AOT ABI and guide texts about strict continuation

**Today.** aot-abi-v7.md:7-9 ('never a proof supplied by an interface or assertion'), :18, :21-24 (the uvm_aot_enter_strict ABI), :33-45, :57-58 ('does not ... remove runtime guards'). aot-abi-v8.md:15-17 (flush before 'strict continuation'), :56-61 ('Source annotations cannot establish these facts'), :69-74 (depth declines and strict continuation). aot-abi-v5.md:11 ('TypeScript annotations and assertions are not proofs.'), :13. aot-guide.md:75; aot-guide.md:81, which falls back to 'the strict native implementation' above 4,096 bridge slots and retries the module with 'strict native lowering'. native-async-guide.md:33 ('guarded when restored; a guard failure resumes the general native implementation'). native-pipeline-optimization.md:11. README.md:92. feature-status.md:166. object-layout-guide.md:71, 76-78, 83-86.

**Proposal.** Write an AOT ABI v9: the typed-register metadata contract; enter_strict, fast_enabled and try_get_* removed from the fixed ABI; unchecked typed loads; panic helper with function/pc/pending count; depth handled by an inline generic call. Mark v7/v8 strict continuation as desktop/historical. Reword aot-guide.md:81: size-limit fallback means one generic copy per function, not a strict twin.

**Impact.** Documentation and ABI versioning only.

### 9. (1) Register allocation and IR invariants (AGENTS.md:72-73)

**Today.** AGENTS.md:72 'only values the AOT always types as dynamic share a register ... kernel/property over-approximations in step with aot/src/scalar.rs and aot/src/property.rs'. The AOT infers kinds itself (scalar.rs:500-560, infer). Integer ranges for parameters and call results are Unknown (aot/src/integer.rs:409-441).

**Proposal.** The compiler assigns typed registers; only registers of the same verified type share. The AOT's infer() becomes a verifier of the emitted table plus representation choices such as u32 ranges. tests/register-allocation.test.mjs keeps its 'native IR unchanged' oracle against the typed table.

**Impact.** Removes duplicated type inference in the AOT; the verifier is linear in instruction count (inferred).

### 10. (2) Removable: _strict copies, wrapper dispatch, uvm_aot_fast_enabled (measured)

**Today.** aot/src/lib.rs:274-282: when scalar analysis applies, it emits the wrapper uvm_aot_fn_N (calls uvm_aot_fast_enabled, then _fast or _strict) and renames the generic body to internal _strict. runtime/src/aot.rs:613-615 exports fast_enabled. Linked map: _strict 949,491 B, _fast 906,383 B, wrappers and single-copy functions 118,682 B. Object file: 172 separate strict copies (text 858,039 + jump tables 84,800 + literals 19,932 = 962,771 B); 53 strict copies inlined into wrappers (~72 KB text + 7,868 B tables); 52 single-copy generic functions 32,959 B.

**Proposal.** Fixed firmware: each function has one body. The exported uvm_aot_fn_N is the typed native body, or the generic body when specialization is declined or the function runs once. Delete the wrapper and fast_enabled from the fixed ABI. Desktop keeps them only for budgets (Option A) or loses them too (Option B).

**Impact.** Upper bound for strict code removed: 1,044,622 B. Real link saving is lower by shared literal pools and changed inlining; measure after a rebuild.

### 11. (2) uvm_aot_enter_strict and the per-instruction resume switch (measured)

**Today.** runtime/src/aot.rs:882-884 and async_execution.rs:203-209 enter_strict(next_pc), which only sets resume. Strict and single-copy bodies start with a switch listing every instruction position (aot/src/lib.rs:286-293). The fast copy has its own resume_dispatch over real resume points only: 0, the instruction after each await, and the catch blocks of awaits (scalar.rs:1084-1099, :1461-1466). The two switches are not shared. Runtime resume sources are only enter_strict, call entry 0 (execution.rs:303) and async/generator continuations (async_execution.rs:1053, generator_execution.rs:11). Measured: 26,266 switch cases in strict IR vs 2,467 in fast IR; strict .rodata is jump tables (function 88: 0x1668 B = 1,434 relocations into its own .text).

**Proposal.** Fixed firmware: remove enter_strict. Before that (S2): emit switch cases only for real entry targets: 0, await/yield successors and their catch/finally targets, generator return/throw targets, plus the next instruction after each property or buffer reload and the call position of each depth fallback that the fast copy actually emits.

**Impact.** Jump tables: 70,580 B (strict, excluding class definitions) + 14,220 B (class-definition strict) + 7,868 B (inlined into wrappers) + 2,920 B (single copy). Cutting dead cases also lets LLVM merge blocks that are no longer entry points (inferred).

### 12. (2) Guard kinds and what replaces each (measured)

**Today.** Entry parameter guards: scalar.rs:1435-1442, guard_scalar, then guard_fallback calls _strict (:1624); 151 sites in 94 functions. Async restore: scalar.rs:1443-1453, which re-checks every native register on each resume because a strict copy may have saved the frame (comment at scalar.rs:1311-1312); 1,312 sites in 51 functions. All 341 u32 exactness checks (scalar.rs:1336-1340) are in restore blocks. Property-read reloads: scalar.rs:1367-1388 and :1599-1603; 303 sites in 109 functions. Buffer-read reloads: scalar.rs:1569-1572; 26 sites in 9 functions. Runtime declines on budget: async_execution.rs:33 and :218. Uncheckable loads use uvm_aot_try_get_number/bool/primitive (runtime/src/aot.rs:680, 700, 726).

**Proposal.** Entry guards: drop once call sites (direct, indirect, closures, runtime-invoked callbacks by descriptor, Array.map lowering) are verified and method bivariance is closed. Property reloads: drop once field and getter types are verified and mutable covariance and narrowing-across-calls are closed. Buffer reloads: replace with the panic-form bounds check (the element kind is proven). Restore and u32 checks: become unchecked unboxing once no strict copy can save a frame. Replace try_get_* with unchecked typed loads in the fixed ABI.

**Impact.** Strict bytes kept alive, by function (excluding class definitions): restore only 12,564 B (5 functions); entry or entry+restore 166,767 B (51); property mixes 504,222 B (94); buffer mixes 48,933 B (9). The guard code inside fast copies also disappears; its size was not measured.

### 13. (2) Must stay: the 32-frame call limit (measured)

**Today.** scalar.rs:1491-1513: before a kernel call, if call_depth > 32 - kernel.depth, it flushes, calls enter_strict(pc) and continues in _strict, so the original call owns the failure (aot-abi-v8.md:69-72). The runtime declines in try_scalar_call (async_execution.rs:248-252). Voice assistant: no scalar_kernel or scalar_adapter symbols, so 0 depth fallbacks.

**Proposal.** Keep the limit (it is a resource limit, not a type). Replace the strict continuation with an inline generic call path in the same native function: flush, uvm_aot_prepare_call, call uvm_aot_fn_target, finish_call, then a typed result with no guard. Alternative: kernels contain no branches (aot-abi-v8.md:59-60), so the deepest call always executes; emit uvm_aot_call_depth_trap at the statically known deepest function/pc after charging the preceding pure instructions.

**Impact.** 0 B for this app; required to delete enter_strict.

### 14. (2) Must stay: checkpoints, ticks, cancellation and watchdog observation (measured)

**Today.** execution.rs:70-98 checkpoint: budget trap, at most 256 instructions, metrics, fatal thread error, control failure. execution.rs:142-163 tick: control and budget checks, pc validation, counting. IR counts: 17,404 tick calls and 5,768 checkpoint calls in fast copies; 23,167 tick calls in strict copies. AGENTS.md:29 'never silently remove checks from infinite loops'.

**Proposal.** Not type guards; keep. In fixed firmware compile out the budget branches (execution.rs:73-76, :152). Follow-on, outside this change: if production firmware does not need exact instruction metrics, poll only on loop back edges and long regions, and drop per-tick pc validation for the trusted fixed image. The per-effect generic helper call plus tick is the remaining 'interpreter in disguise' cost that sound types alone do not remove; typed helper specialization is the next step.

**Impact.** No size change from types alone. Tick and helper calls dominate remaining runtime support (inferred).

### 15. (2) Must stay: async and generator resume (measured)

**Today.** Fast copies resume awaits themselves: restore_entry, then the resume_dispatch switch (scalar.rs:1431-1466). Generators are never compiled twice (scalar.rs:1013-1015 returns None for is_generator) and keep the generic body with its all-positions switch. Voice assistant: 51 async functions compiled twice, 4 compiled once, 0 generators.

**Proposal.** Keep the resume switches over real resume points. Restoring becomes plain typed unboxing (later: native scalars stored in the frame). Generators keep the generic body with the reduced switch from S2 until fast lowering supports yield. Close the generator gap in which the first resume value is typed TNext but is undefined.

**Impact.** Restore guard code removed (1,312 sites); resumes get faster (not measured).

### 16. (2) Must stay: exceptions and finally

**Today.** Throw and catch edges after invoke, await and calls (lib.rs:318-327; scalar.rs:1574, 1588-1590). Catch destination registers are always dynamic (scalar.rs:525-529). Dirty native values are flushed before every effect (scalar.rs:1553).

**Proposal.** Unchanged for application throws, including catchable JSON decode errors. New panic checks (unwrap, index, key) are fatal: they add no catch edge and need no flush; only the pending pure-instruction count is passed so diagnostics match the interpreter.

**Impact.** Keeps semantics while making boundary checks cheap inside native scalar regions.

### 17. (2) Desktop AOT with explicit budgets

**Today.** Budget parity tests: native-calls.test.mjs:95-99 runs every budget from 1 to the total; native-records.test.mjs:175; aot_scalar_tests.rs:390.

**Proposal.** Option A: desktop uvm-aot without --fixed-firmware keeps dual emission; add a desktop 'fixed semantics' mode so host tests can exercise the firmware code shape. Option B (inferred, needs proof): pure groups are straight-line and free of effects and traps (aot-abi-v5.md:11), so when the remaining budget r is smaller than the group cost, charge r and trap at group start + r. Kernel calls use the inline generic path under a budget. Effects already tick individually. With B, strict emission can be deleted everywhere.

**Impact.** B gives one native code shape for desktop and firmware, so host parity tests cover firmware code.

### 18. (2) RAM and stack effect (measured)

**Today.** Measured frames (entry a1,N): 172 strict copies all 32 B; 277 wrappers and single-copy functions all 32 B; fast copies average 82.5 B, largest 240 B. The thread-stack planner counts wrapper + fast + strict per nesting level ('the failing fast guard retains its frame while strict execution runs', tests/thread-stacks.test.mjs:103-125, expecting 224 B for 32 + 128 + 64).

**Proposal.** After strict copies are removed, the plan for each level is the single body; fold the wrapper into it.

**Impact.** Up to 64 B per nesting level, so about 2 KB worst case per owner or worker stack over 32 frames (inferred from the measured frame sizes).

### 19. (3) Same semantics in interpreter and AOT: typed bytecode plus a build-host checker

**Today.** The interpreter checks operand types on every instruction. The AOT trusts only its own inference plus guards. The compiler type-checks with tsc (compiler/index.mjs:93-102) but writes no types into the package.

**Proposal.** (a) The next package version adds a typed section: register types per function, signatures, layouts, and typed decode plans. The fixed image strips it. (b) The build host checks every instruction's operand and result types, the way a WebAssembly validator would, before AOT emission, and rejects unsound packages. (c) Every check at a soundness boundary is an explicit opcode run by both executors: unwrap, index/key panic, typed decode, checked conversion, typeof/instanceof/discriminant tests, and native result validation in the shared helper. (d) The AOT omits only implicit operand-kind checks that verified types prove. The interpreter keeps them; they are unreachable for verified packages and protect the simulator from edited .uvm files. (e) The safe loader can optionally run the checker in tests, so a compiler bug shows up as a load error, not divergence. (f) Panic messages, failure function/pc and instruction counts match the interpreter. (g) Optional typed opcodes (number add vs concat) are run by both executors.

**Impact.** Keeps 'do not trust source assertions': trust moves from TS to checked bytecode. A compiler bug fails the build instead of producing memory-unsafe native code.

### 20. (3) Decision: panic form vs Option form (measured)

**Today.** tsc is run without noUncheckedIndexedAccess (compiler/index.mjs:62), so arr[i] and rec[k] are typed T but can be undefined at run time. `!` is erased (libraries-guide.md:34).

**Proposal.** PANIC (type T; fatal trap like Rust indexing or unwrap):
- `v!` on T|null|undefined; add an SDK expect(v, message) helper.
- `a[i]` read on arrays, tuples with a non-literal index, strings, Buffer, typed arrays and PackedArray: i must be an integer in [0, length) and not a hole.
- `a[i] = v`: i must be in [0, length]; i == length appends; otherwise panic.
- `r[k]` or `r.k` on index-signature or Record types whose value type excludes undefined: missing own key panics.
- Array destructuring checks length.
- A TDZ read of a captured let panics.
OPTION (type T|undefined; no trap; narrow with !== undefined, ??, ?. or `!`): a.at(i), map.get(k), find/findLast, pop/shift, optional properties p?: T, index signatures declared with T|undefined or Partial&lt;Record&lt;K,T>>, and Object.hasOwn or `k in r` for presence.
Keep noUncheckedIndexedAccess off so the static type of the panic form equals TypeScript's.
Panics are fatal traps, not catchable: AGENTS.md:55 and :59 already make VM traps fatal; Rust panics are not for control flow; fatal needs no exception edge or flush; and neither option matches JavaScript (which returns undefined). External-data failures are recoverable throws instead.

**Impact.** Element reads that gain a bounds/presence panic (AST count, excluding config.ts): 76 in SDK .ts, 125 in examples. Most are already bounds-checked inside helpers (inferred).

### 21. (3) Decision: typed JSON decoding of external data

**Today.** Built-in JSON.parse (op 129) returns dynamic values and is fatal on error; @silicts/json tryParse returns JsonValue (sdk/json/index.ts:4-9). Applications validate by hand and then cast: examples/wifi-server/live.ts:10-20 uses `value as unknown as LedCommand` plus four typeof/range checks; examples/voice-assistant/live.ts:611-620, :650, :673 use identity casts after narrowing.

**Proposal.** JSON.parse&lt;T>(text) (also response.json&lt;T>() and tryParse&lt;T> returning {ok:true,value:T}|{ok:false,error}).
- The compiler builds a bounded decode plan from T, interpreted by one runtime decoder shared by the interpreter and the AOT.
- Supported: boolean, number, string, numeric kinds (checked integer and range), literal types, T|null, optional properties, arrays and tuples, nested interfaces, index signatures, enums, and discriminated unions with a literal tag.
- Compile errors: functions, classes with methods, Map/Set/Date/bigint without a codec, non-discriminated object unions, unconstrained generics.
- Runtime: undeclared keys are skipped and never allocated. Throw a catchable DecodeError with a JSON path for a missing required key, null where not allowed, the wrong JSON kind, an out-of-range or fractional integer, or exceeding the existing 16 KiB / depth 8 / 256-value limits.
- Build the result directly into T's record layout, so field kinds are proven.
- Untyped JSON.parse returns JsonValue.

**Impact.** Removes the hand-written checks and casts above; strips unneeded fields before allocation, so less RAM than tryParse plus copies (inferred).

### 22. (3) Native bindings and builder-provided data

**Today.** Binding descriptors are matched to SDK exports by symbol (compiler/bindings.mjs:17-40). Native results are typed per binding version (AGENTS.md UVM37 paragraph). Callback contracts live in compiler/callback-contracts.mjs. In bindings.mjs:17-60 I did not find a check that a descriptor's parameter and result kinds equal the declared .d.ts types (inferred from reading that range only). sdk .d.ts files contain 4 `any`.

**Proposal.** Make the descriptor the single source of truth: check, or generate, that the .d.ts signature equals the descriptor kinds at build time. Runtime-invoked callbacks (UI events, GPIO, onData, timers) get parameter types from descriptors, so their entry needs no guard. The shared native-call helper validates native result kinds once, the same in both executors. Native-library ABI1 stays number-only.

**Impact.** Closes the 'data from outside' boundary for native data; needed for S5a.

### 23. GAP: sources of `any`

**Today.** compiler/index.mjs:62 enables allowJs and checkJs (JavaScript libraries are implicitly any) and :65 uses stock lib.es2022.d.ts, where JSON.parse returns any, Array.isArray narrows to any[], promise rejection reasons and catch callbacks are any, and Object.values({}) returns any[]. The compiler already detects Any flags (compiler/bigint.mjs:68, async.mjs:93).

**Proposal.** Smallest rule: a compile error whenever any expression's checker type contains Any (explicit, implicit or inferred), including results of lib calls. Ship SilicTS lib overrides: JSON.parse returns JsonValue (or the decoder); isArray narrows to unknown[]; rejection reasons are unknown; JSON.stringify takes serializable data and returns string; RegExp groups are string|undefined. JavaScript libraries need .d.ts files with no any.

**Impact.** Without this, 'every value has a known type' does not hold.

### 24. GAP: 'statically castable' must mean sound assignability, which tsc's is not (measured)

**Today.** tsc assignability allows method parameters to be checked in both directions (method shorthand), writable arrays and properties that accept wider types (Dog[] to Animal[], then push a Cat), optional properties added through width subtyping (a source lacking p can be assigned to {p?: number} while the real object holds a string p), and implicit index signatures. Instances that the cast rule rejects: sdk/canvas/index.ts:208 (`as unknown as CanvasRenderingContext2D`) and examples/wifi-server/live.ts:16 (`as unknown as LedCommand`). AST count: SDK 10 non-const casts and 1 double cast; examples 6 and 1; voice-assistant live.ts:619/650/673 are identity upcasts after narrowing and remain legal.

**Proposal.** Define castable as S assignable to T under a SilicTS relation checked by the compiler at every conversion point (assignment, argument, return, initializer, spread, `as`). (1) Method parameters are checked one way only; class overrides must widen parameters. (2) Writable property and element types must match exactly; widening needs a readonly target (Rust &mut invariance). (3) Adding an optional or index-signature property requires a fresh literal or a source that already declares it. Fix canvas with `class Context implements CanvasRenderingContext2D`; fix wifi-server with JSON.parse&lt;LedCommand>. Alternative to (2): check every store against the type the object was created with, Java-style, at a runtime cost on stores.

**Impact.** Required before removing entry and property guards; rejects some existing code.

### 25. GAP: narrowing that survives calls

**Today.** tsc keeps narrowing of mutable property paths (obj.x) and captured `let` variables across calls that can change them. Example: after typeof obj.x === 'number', calling f() that sets obj.x = 'a' leaves obj.x typed number.

**Proposal.** Smallest rule: the typed register table uses declared types for property reads and captured mutable variables. Where tsc's narrowed type differs and a call, await, yield or store lies between the narrowing and the use, report a compile error suggesting a const copy before narrowing. Alternative: emit a checked tag test that panics at that use.

**Impact.** Without it, removing property-read guards is unsound (an unboxed number could actually hold a string).

### 26. GAP: definite assignment, constructors and declared fields (measured)

**Today.** tsc accepts `f!: T` and `let x!: T` without proof, `declare` class fields, and constructors that use `this` (method calls, passing this, a base constructor calling an override) before fields are set. AST count: 0 uses of `!:` in SDK or examples.

**Proposal.** `!:` and `let x!:` are allowed only when the compiler proves assignment on every constructor or flow path before any read. Until all own fields are definitely assigned, `this` may be used only for field writes and super(). Base constructors may not call overridable methods. `declare` fields are rejected in application code. Otherwise suggest T|undefined plus unwrap.

**Impact.** Prevents reads of undefined where a field type says number.

### 27. GAP: array holes and sparse arrays

**Today.** AGENTS.md:29 requires sparse-array semantics for Array.map. tests/native-calls.test.mjs:85-94 tests holes created by `delete source[1]`. new Array(n), length growth and writes past the end also create holes that read as undefined while typed T.

**Proposal.** Holes cannot exist: reject `delete a[i]` at compile time; writes past the end panic; `length = n` may only shrink; new Array(n) requires a fill value (or Array.from with a map). Reading a hole is unreachable; the panic covers malformed packages.

**Impact.** Required for element types to be sound and for panic-form indexing.

### 28. GAP: type predicates, overloads, unbound methods, generator resume value, generics (measured)

**Today.** tsc trusts `x is T` and `asserts x is T` bodies without checking. Overload implementation signatures are loosely checked against the overloads (2 overload declarations in SDK, 0 in examples). Extracting obj.method loses `this`. A generator's first next() resume value is typed TNext but is undefined. Generic T values are erased.

**Proposal.** Predicates: allow only predicates that tsc itself infers (TS 5.5), or whose body is one narrowing expression the checker narrows to T; otherwise a compile error. Overloads: only in trusted SDK .d.ts; in source, use the implementation's union return type. Reading a method that uses `this` without calling it is a compile error unless it is wrapped in an arrow function. Generators: the resume value is TNext|undefined. Generics stay boxed (tagged) unless the compiler specializes them per type; that is not unsound.

**Impact.** Closes the remaining holes. Union, unknown and generic values still carry tags; tests on those tags are program logic, not speculative guards.

### 29. (4) tests/native-calls.test.mjs

**Today.** :72-84 'guard misses preserve ordinary coercion and checked primitive conversion' uses `any` (append(value:any), any[] mapped through (value:u8)=>u8). :85-94 depends on holes. :95-99 tests every budget boundary. :100-107 tests the 32-frame limit. :59-68 assert scalar kernels exist in the IR.

**Proposal.** :72-84 becomes compile-rejection tests (any; number[] passed to a u8 callback; `as` downcast) plus a checked-conversion parity test (u8(300) panics identically). :85-94 becomes compile errors for `delete a[i]`, plus length-snapshot/mutation/exception parity without holes. :95-99 stays only for desktop dual builds, or tests Option B. :100-107 stays and also runs fixed mode (inline generic depth path; same message and pc). Add fixed-mode IR checks: no _strict, enter_strict, fast_enabled or try_get_.

**Impact.** The test suite keeps the interpreter as the oracle.

### 30. (4) Runtime unit tests (runtime/src/aot_scalar_tests.rs, aot_property_tests.rs)

**Today.** aot_scalar_tests.rs: :89 primitive ABI guards kind without side effects; :199 rejects wrong types; :220 scalar_entry_guards_do_not_change_the_generic_fallback_state; :256 register presence (restore); :334 checkpoints reject budgets; :390 optimized_and_strict_native_execution_match_interpreter_budget_boundaries; :475 guards preserve exact bits; :1063 constants never pass scalar guards; :1095 adapter declines before nested depth fault. aot_property_tests.rs: :101 field bridge declines without effects; :145 strict_continuation_selects_current_function_pc_without_charging; :155 slot guards decline budgets/depth; :204 invalidation after delete/descriptor/prototype change.

**Proposal.** Keep all of them under cfg(not fixed-aot) for desktop and simulator ABI coverage. Add fixed-aot tests: mount rejects budget != 0; fast_enabled is a constant; unchecked typed loads; panic helper pc and count accounting; the build-host checker rejects mismatched register types and opcode operands. Rewrite :204 so only layout dispatch is tested, not kind fallback.

**Impact.** No loss of desktop coverage.

### 31. (4) AOT crate tests (aot/src/*.rs, aot/tests/*.rs)

**Today.** scalar.rs tests: :1991 deferred property scalar flushed on success not throw; :2016; :2057 scalar_kernel_size_cap_and_strict_fallback_keep_original_instructions. property.rs :239 scalar_property_result..._continues_after_completed_getter; :294 property_emission_keeps_generic_fallback. integer.rs :584 guarded_parameters_never_acquire_integer_storage. primitive.rs :299, :375 'llvm_verifies_primitive_operations_guards'. aot/tests/fixed_firmware.rs :115 and :294 check fixed registration and IR; lowering.rs :245 continuations.

**Proposal.** Parameterize emission tests by mode. Fixed mode asserts a single body per function, a resume switch limited to real targets, no guard_fallback or enter_strict, and an inline generic depth path. Add checker tests: typed table vs bytecode; bad tables rejected before emission (like lowering.rs:110 'public edited IR is rechecked'). Keep the property 'never replay a getter' tests for desktop.

**Impact.** —

### 32. (4) Other JS suites and firmware verification (measured)

**Today.** native-records.test.mjs:126 requires enter_strict in the IR; :128-130 'interface assertions cannot bypass descriptors' (any plus `as`); :137-140 scalar field guards after await, with `record.count='changed'` on an any value. native-scalar-reads.test.mjs:57 requires enter_strict; :61 `actual as PackedArray<u32>` from any. thread-stacks.test.mjs:77-125 plans wrapper + fast + strict frames. register-allocation.test.mjs checks native IR is unchanged. tools/verify-firmware.mjs:139-161 checks symbols. Counts of `any` in tests: bigint 17, native-records 11, loose-equality 6, native-calls 4, native-scalar-reads 3, and about 10 suites with 1.

**Proposal.** Turn tests built on any and downcasts into compile-rejection tests, plus typed equivalents using unions and narrowing. Invert enter_strict assertions in fixed mode. The thread-stack planner charges one body per level. verify-firmware (next to validateFirmwareExecutionValidatorSymbols at :142) rejects local _strict symbols, uvm_aot_enter_strict, uvm_aot_fast_enabled and uvm_aot_try_get_* in fixed firmware.

**Impact.** Loose equality and dynamic coercion tests may become interpreter-only, or be removed if the sound subset bans mixed-type == (open question).

### 33. (5) S1: budget as a compile-time constant in fixed firmware (measured)

**Today.** Wrapper branch on fast_enabled (lib.rs:281). Budget is always 0 in firmware (lib.rs:96; esp32s3 lib.rs:1539-1541; threading.rs:1362, 1588).

**Proposal.** Pass a fixed flag to emit_llvm; the wrapper calls _fast directly. The fixed-aot runtime cfg makes fast_enabled true and mount rejects budget != 0 (lib.rs:3065). No language change, no desktop change.

**Impact.** The 58 strict copies that no fast copy references disappear: 130,992 B (text + rodata + literal, measured per section), plus wrapper dispatch of about 5.5-7.6 KB. About 6.7-7% of compiled TypeScript; realized saving inferred.

### 34. (5) S1b: remove restore-guard fallbacks where they cannot fire (measured)

**Today.** Restore guards exist because a strict copy may have saved the frame (scalar.rs:1311-1312). Five functions enter strict only through restore guards. All 341 u32 exactness checks are in restore blocks.

**Proposal.** After S1, frames in those 5 functions are saved only by fast code, so emit unchecked unboxing and drop strict (12,564 B). More generally, record in the frame that strict code saved it, and route resumption to strict directly. Then all 1,312 restore guards become unchecked unboxing in every function, before sound types exist.

**Impact.** 12.6 KB measured; restore-guard code in fast copies not measured; faster resumes (not measured).

### 35. (5) S2: resume switches over real targets only (measured)

**Today.** Strict and single-copy bodies switch over every instruction position (lib.rs:286-293): 26,266 cases. Fast copies need 2,467.

**Proposal.** The emitter computes the set of targets: 0, await/yield successors, their catch/finally blocks, generator return/throw targets, and the entry positions the fast copy actually uses. Unknown resume positions still trap through invalid_resume.

**Impact.** About 92.7 KB of jump tables while strict copies exist (70,580 + 14,220 + 7,868 B), plus 2,920 B in single-copy functions. Permanent part after S5 is about 15-17 KB (class-definition and single-copy bodies). Code from dead dispatch blocks not measured. Desktop benefits too.

### 36. (5) S3: one generic copy for functions that run once (measured)

**Today.** compiler/classes.mjs:278-284 emits one 'definition' function per class declaration and invokes it once. Voice assistant: 8 Object_definition_* functions with fast 138,487 B and strict 181,144 B (Object_definition_88 alone: 56,125 + 72,945 B). startup (function 0) has no strict reference: fast 12,786 B, strict 16,322 B.

**Proposal.** The compiler marks run-once functions (class definitions owned by a module initializer, startup); the AOT emits only the generic body for them, with the S2 switch. startup keeps its fast copy because it is smaller and S1 already removes its strict copy.

**Impact.** 138.5 KB (the fast copies of the 8 definition functions), no speed loss on hot paths (inferred).

### 37. (5) S4: sound subset, typed table and build-host checker (measured)

**Today.** No typed metadata. The cast checks are partial (library.mjs:64-71; primitives.mjs:212-215).

**Proposal.** Implement the compile-time rules (no any, sound casts, method and writable variance, narrowing across calls, `!:`, holes, predicates, overloads), the `!` unwrap and index/key panic opcodes, typed JSON decode, and the descriptor/.d.ts consistency check. Emit the typed section and run the checker in uvm-aot. Rewrite the existing code: sdk/canvas/index.ts:208, examples/wifi-server/live.ts:16, the 2 SDK overload declarations, the 4 `any` in SDK .d.ts files, and tests that use any.

**Impact.** No flash change on device (the table is stripped from the fixed image). Prerequisite for S5.

### 38. (5) S5: remove guards by kind (measured)

**Today.** Strict bytes per guard kind, from the class-totals table.

**Proposal.** S5a, entry guards (sound function types plus descriptor callbacks): 51 functions, 166,767 B including restore. S5b, property-read guards (sound field and getter types, narrowing rule, variance rule): 94 functions, 504,222 B. S5c, buffer reads (panic-form bounds): 9 functions, 48,933 B. Once a function has no way into strict, its restore guards become unchecked automatically.

**Impact.** 719.9 KB of strict copies plus guard code in fast copies (not measured).

### 39. (5) S6: delete strict machinery from the fixed ABI; totals (measured)

**Today.** Measured baseline: object 2,021,460 B; linked map 1,974,556 B of compiled TypeScript.

**Proposal.** Remove _strict emission, uvm_aot_enter_strict, uvm_aot_fast_enabled and uvm_aot_try_get_* from fixed builds and add the verify-firmware symbol checks. Desktop: keep dual emission for budgets (Option A) or move to exact budget traps (Option B) and delete strict everywhere.

**Impact.** Upper-bound total: 863.5 KB of strict copies removed (1,044.6 KB minus the 181.1 KB kept as generic class-definition bodies), plus 138.5 KB of definition fast copies, about 15 KB of jump tables and about 6 KB of wrappers. That is about 1.02 MB, roughly 51% of compiled TypeScript. What remains is about 0.95-1.0 MB: fast copies excluding definitions 795.7 KB, generic definitions about 167 KB, single-copy functions 33 KB. Realized numbers need a rebuild. Speed and stack: stack savings about 2 KB worst case (inferred); speed must be measured on the board with a bench app.

## Open questions (as asked then; see the README for the user's decisions)

- Does production firmware need exact instruction metrics (checkpoint counting, per-tick pc validation), or only cancellation and watchdog polling? This decides whether checkpoints and ticks can be reduced after the strict copies are gone.
- Desktop budgets: keep dual (fast + strict) emission on desktop only (Option A), or implement exact budget traps inside the single native body (Option B), so desktop and firmware share one code shape and strict emission can be deleted?
- Writable variance: a compile-time rule (writable properties and elements must match exactly; widening needs readonly) that rejects some existing TypeScript, or a Java-style check on every store against the object's creation type, at a runtime cost on stores?
- Narrowed property paths and captured lets after a call: compile error (copy into a const first) or a checked re-narrowing that panics at the use site?
- JSON decode details: duplicate keys (last wins vs error), null vs missing for optional fields, fractional or out-of-range values for integer fields (throw is proposed), how much of discriminated unions to support, and whether a catchable DecodeError is acceptable (recommended) rather than fatal.
- Is `a[a.length] = v` (append through an index) allowed, or must appends use push()? Should panic diagnostics include the index and length or the key?
- JavaScript source libraries (allowJs/checkJs): reject them, require hand-written .d.ts files with no any, or treat them as an unknown-typed boundary that needs decoding?
- Generic functions: keep T boxed (smaller flash) or specialize per instantiation (faster, larger flash)?
- Should mixed-type loose equality (==) and other dynamic coercions stay legal in the sound subset? tests/loose-equality.test.mjs uses any 6 times.
- Should the simulator's safe loader also run the typed-bytecode checker, as a guard against compiler bugs, or only the AOT build host?
- Which package version and magic carry the typed section and the new panic/decode opcodes? The next would be UVM38 after UVMb. Should older packages keep today's dynamic semantics and dual AOT emission indefinitely?
