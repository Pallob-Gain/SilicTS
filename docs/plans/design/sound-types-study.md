<!-- SilicTS planning document. Project license not selected. -->

> Provenance: copied on 2026-12-11 from the session scratchpad file `sound-types/critique.md`, which is temporary. The content is unchanged except that scratch paths were rewritten to the copies in `docs/plans/design/`, or marked "evidence not preserved". It is the skeptic's synthesis of the strict-typing study; the four investigator reports behind it are rendered in [evidence/](evidence/). The user later decided its open questions (see the README).

# Sound typing study: the 12 rules and counterexamples C1-C9

## Verdict

The investigators' rules are not enough on their own. With 9 more rules they would be, and then fixed firmware could drop every runtime type guard and every strict copy. They would not make firmware free of runtime checks:
- Panic checks remain as traps.
- Decode errors remain as catchable throws.
- Union and Option tests remain as ordinary branches.
- Property access through structural types still needs a runtime dispatch.

The flash saving is real: about 1.03 MB upper bound, measured. The speed saving is not measured, and most of the remaining per-instruction cost (ticks and helper calls) is not caused by unknown types.

How I checked: I compiled 66 probes with the compiler (`compileSource`, desktop target) into scratch only, and ran the accepted ones on the existing headless interpreter, `target/release/uvm-runtime.exe`. That binary was built on Dec 11 at 01:20 and does not include the other agent's runtime edits. I did not run the simulator, build anything or edit the repo; `git status` shows no new files.

## Counterexamples that survive the proposed rules

Each one below was accepted by today's compiler, and the interpreter run shows the run-time value differs from the static type, unless noted.

**C1. Numeric kinds flow into `number`.** This is the biggest hole and no investigator listed it.
- The kinds are declared as `number & {brand?}` (sdk/primitives.d.ts:7-30), so TypeScript accepts u8..u64/f32 wherever `number` is expected.
- The compiler's Number() boundary check (compiler/primitives.mjs:78-93; callers index.mjs:1567 and :1721, primitives.mjs:221) only covers declarations with initializers, `=`, `return`, and arguments to calls that are not declared in a .d.ts file.
- 13 accepted routes put a u64 or f32 into a `number` slot: object field, array element, readonly array, tuple, callback parameter, `number|string` union, `typeof u === 'number'` on unknown, catch plus typeof, `Promise<u64>` assigned to `Promise<number>`, `Math.max`, default parameter, field initializer, and an f32 in a `readonly number[]`.
- Interpreter result: every u64 route trapped with "primitive integer cannot cross a number boundary" (runtime/src/primitives.rs:55-61). The f32 route computed silently: `xs[0] === 0.1` was false.
- Two more facts make this worse:
  - `typeof` returns 'number' for every Primitive (runtime/src/values.rs:1403).
  - TypeScript types kind arithmetic as `number` while the compiler infers the kind. Probe kindArithInfer: `const s = a + a` with `a: u8(200)`; `[s]` is a TypeScript `number[]` that holds u8 144.
- So TypeScript checker types cannot be the source of register representations.
- Today only the guard protects the AOT: `try_number` accepts only `Value::Number` (runtime/src/execution.rs:110-115), so a mismatch falls back to strict code.
- Existing code with this widening: 7 sites, all in examples/music (compressed.ts:11 ×2 and :14, player.tsx:59, playlist.tsx:39, canvas.ts:114, main.tsx:44); none in sdk.

**C2. Optional parameters dropped by assignment.** Assign `(x?: number) => …` to `() => …`, then to `(s: string) => …`; the same works with interface and class methods. Probes optionalArity and optionalArityMethod: `x` received 'str'.

**C3. Custom thenables.** `await t`, `Promise.resolve(t)` and `return t` from an async function are all typed `number`. The interpreter yields the thenable object itself in all three probes. AGENTS.md says custom thenables are unsupported, but nothing rejects them.

**C4. `void` turned into `never`.** `const cb: () => void = () => 'str'`. Then `typeof v !== 'undefined'` narrows `v` to never, which can be assigned to `number`. The run printed `string` for a number-typed const.

**C5. Generator resume values.** `const x = yield 1` is typed TNext, but any `it.next()` without an argument delivers undefined. TypeScript rejects this only for for-of. This affects every resume, not just the first as the reports said.

**C6. Library result types that disagree with the runtime.**
- `JSON.stringify(undefined)` and `JSON.stringify(fn)` return undefined, typed string.
- In `/a(b)?/.exec('a')`, `m[1]` is undefined although it is within bounds (length 2), so panic indexing alone does not prove it is a string.
- The enum reverse lookup `E[5]` returns undefined, typed string.

**C7. Implicit index signatures.** `{a: 1, b: 'str'}` goes to the type alias `{a: number}`, then to `{[k: string]: number}`. Reading `d['b']` gives a string.

**C8. Built-in generic classes are bivariant through their methods.** `Map<string, number>` assigned to `Map<string, number|string>`, then `set('k', 's')`: `m.get` on the original returns a string. The contravariant-method rule must therefore re-measure the library's generic types too, not only user code.

**C9. Temporal dead zone.** A hoisted function that reads a later `let` traps today: "Cannot access lexical variable before initialization". This is a check that must survive as a trap; it is not a type guard.

**Reconfirmed from the reports:** narrowing that survives `await` or a closure, out-of-range destructuring, array growth, and holes.

**Checked and not holes:**
- `in` narrowing: TypeScript 5.9 gives unknown.
- Spreading a class with a getter: TypeScript drops the getter.
- Static class initialisation order: TypeScript error.
- for-of with a TNext generator: TypeScript error.
- `reduce` on an empty array: throws a catchable Error, as JavaScript does.
- Different getter and setter types.

**Interpreter versus AOT parity.** Today the fast code cannot differ from the interpreter, because any mismatch falls back to strict code. Without guards, any remaining hole means the interpreter computes or traps while the firmware reads the wrong bits. If typed loads later include pointers, that becomes memory corruption.

A bytecode verifier only proves heap reads (property, element, await and indirect-call results) if it also implements the full relation. Otherwise those reads trust the compiler.

## Corrections to the reports

- The proposed Option form does not exist yet. `Array.at` fails to compile ("Array.at is not implemented"), and the string operation table has no `at` (compiler/library.mjs:589). It must be implemented before panic indexing ships.
- "Take candidate kinds from checker types" does not work for numeric kinds (see C1).
- The "8 implicit number-to-kind sites" count covers only one direction. C1 is the other direction.
- Spot checks of the reported numbers all match:
  - application.ll has 225 `_fast` and 225 `_strict` definitions, 329 `uvm_aot_enter_strict` calls and 1,312 `register_initialized` calls.
  - In the firmware map, `_strict` code is 949,491 B in 172 functions and `_fast` code is 906,383 B in 225 functions.
  - The guard that always fails on `name: string` is real. It is in fn249_fast.ll lines 188-196, and its cause is in aot/src/scalar.rs:442-451, where ADD and EQ require Number for both operands.

## The rule set (short list)

1. **No `any`.** Ship a SilicTS standard library that uses `unknown`, with the C6 result types corrected. Add a conformance test for every library or SDK result type the AOT trusts. JavaScript sources need declarations without `any`.
2. **`as` is only an upcast** under the SilicTS relation, plus `as const`.
3. **A SilicTS assignability relation**, checked by a pass after TypeScript at every assignability site, including library generics:
   - method and setter parameters are contravariant;
   - mutable fields, array elements and index signatures are invariant; readonly is covariant;
   - readonly is not assignable to mutable;
   - no implicit index signatures (C7);
   - optional or default parameters cannot be dropped (C2);
   - numeric kinds and `number` are disjoint everywhere (C1);
   - classes are nominal: no structural values typed as a class, no `setPrototypeOf`, no `Object.create(proto)`.
4. **The compiler's SilicTS type of each expression sets its representation**, not TypeScript's type. Kind arithmetic keeps its kind through inference, containers and generics.
5. **Narrowing:**
   - it is a proof only for const locals and parameters that are never reassigned;
   - property paths and closure-assigned `let`s lose their narrowing across any call, await, yield or store (compile error: "bind it to a const");
   - getters never narrow;
   - `typeof x === 'number'` narrows to a numeric union that needs `Number()` or a kind test;
   - `void` values cannot be narrowed or used (C4).
6. **Verified predicates and overloads.** Type predicates and assertion functions must be proven by their bodies. Overloads are allowed only in trusted .d.ts files, or the implementation's return type must be checked against each overload.
7. **Initialisation:**
   - no `!:` and no `let x!:` (0 uses today); use Option instead;
   - constructors follow a two-phase rule (fields first, then `this`);
   - a temporal-dead-zone read is a compile error when provable, otherwise a trap.
8. **Panic form versus Option form:**
   - `x!` is unwrap: a trap on null or undefined.
   - `a[i]` on arrays, strings, Buffer, typed arrays and PackedArray requires an integer index within bounds and traps otherwise.
   - `a[i] = v` requires `i ≤ length`.
   - There are no holes: `delete a[i]` is rejected, `length` may only shrink, and `new Array(n)` needs a fill.
   - Reading an index signature whose value type excludes undefined traps when the key is missing.
   - Destructuring without a default is the panic form; with a default it is the Option form.
   - The Option forms are `at`, `get`, `find`, `pop`, `shift`, optional properties and `T | undefined` signatures.
9. **Async and generators:** awaiting, resolving or returning a non-Promise type that has a `then` member is a compile error (C3). A `yield` expression is typed `TNext | undefined` (C5).
10. **External data:**
    - `JSON.parse<T>` and `decode<T>` throw a catchable error when the value is not a member of T: missing field, wrong kind, null, out of range, unknown variant or duplicate key. The user's "missing property" rule is one case of this.
    - Undeclared fields are skipped.
    - Native results and callback arguments come from one descriptor schema that generates or checks the .d.ts declarations.
11. **Generics:** monomorphize by representation, or use a uniform box. Neither needs a check.
12. **Trust chain (closes the parity gap without device guards):**
    - the compiler emits a typed register table;
    - the build host verifies it before LLVM, like Wasm validation;
    - the simulator runs a checked mode that validates every register write against the table and traps on a mismatch, so any remaining hole shows up in the simulator instead of as silent corruption on the board;
    - the AOT never turns a `never` type into LLVM `unreachable`; exhaustive-switch fall-through becomes a trap.

## What stays at run time

**Fatal traps.** These bypass catch/finally, as AGENTS.md lines 55 and 59 already require for VM traps, and match Rust's panic=abort. They need no exception edge and no flush.
- unwrap and index or key panics;
- checked conversions such as `u8(x)`;
- the 32-frame call limit;
- temporal-dead-zone reads that are not proven;
- resource and string quotas;
- native-library result mismatches, which already cost one compare (runtime/src/native.rs:222-256).

**Catchable throws:** JSON and schema decode errors, and application throws.

**Ordinary branches, not guards:** union, Option and unknown tag tests; typeof, instanceof and discriminant tests.

**Still needed until layout rules exist:**
- Representation dispatch on property access: Object, Frozen, packed record, dictionary fallback, accessor-backed interface fields.
- Cancellation and watchdog checkpoints.
- Async and generator resume switches over the real resume points.

## Flash and speed for the voice assistant

Measured from the existing artifacts:
- Compiled TypeScript is 1,974,556 B. Strict code is 949,491 B in separate sections, plus about 78.8 KB inlined into 53 wrappers (estimate), so about 1.03 MB is the upper bound for removal.
- 127,644 B of strict code is already unreachable in firmware, because firmware always runs with budget 0 (runtime/src/lib.rs:96; platforms/esp32s3/src/lib.rs:1541; workers inherit it, runtime/src/threading.rs:1362 and 1588).

Cumulative staged upper bounds from the guards report (section sizes): 128 KB, then 140, 245, 508, 913, 950, 980 and finally 1,028 KB. Typed JSON decoding is estimated at another 190-200 KB, which is inferred. Not measured: how much the fast copies shrink, and what a rebuild actually links.

Speed is not measured.
- Statically, 24 functions run strict from entry on every call and 25 switch to strict partway through. Removing their guards takes them to fast-path speed.
- Most of the cost per operation on the board (memory note, 2026-12-10: empty loop step 8 µs, property read 37 µs) comes from 17,404 tick calls, `__get_property`/`__set_property` helpers and `Value::String` clones on every move or constant load. Sound types alone do not remove those.
- The firmware is at 97% of its app partition, so the freed flash could also allow building the Rust code at opt-level 2. That is inferred.

## AGENTS.md changes

- **Paragraph 29 (AOT ABI v8), and 9 (UVM34) and 31 (UVM24).** Replace "exact runtime-kind guard", "interface assertions never prove representation", "assertions never prove a field type", "source assertions never establish numeric representations" and "do not trust source assertions" with: "Checked SilicTS types (verifier-checked register tables) define representation; `as` is an upcast only; fixed firmware emits no kind guards and no strict copies." Keep "never expose Rust managed-value layouts".
- **Paragraph 25 (fixed AOT).** Fixed firmware runs only with budget 0, and mount rejects any other value. Replace "scalar guards" with: verify-firmware rejects any `_strict` function, `uvm_aot_enter_strict`, `uvm_aot_fast_enabled` or `uvm_aot_try_get_*` symbol.
- **Line 51 (budgets) and "Explicit instruction budgets retain the strict path".** Budgets exist only in the interpreter and desktop AOT.
- **Lines 55 and 59.** Add the panic class (unwrap, index, missing key, temporal dead zone, conversion) as fatal traps.
- **Line 61.** `JSON.parse<T>` throws a catchable decode error; untyped `JSON.parse` is rejected; old packages keep the fatal contract.
- **Line 29, "sparse-array semantics" for Array.map.** Arrays have no holes.
- **New:** numeric kinds are disjoint from `number`; custom thenables are compile errors; the simulator has a checked typed-register mode.

## Staged plan

**Stage 0: firmware only, no language change.** Rebuild and measure each step.
- S1: in fixed firmware the wrapper calls `_fast` directly, which drops about 128-131 KB of unreachable strict code.
- S2: resume switches list only real resume targets (about 93 KB while strict copies exist).
- S3: run-once class-definition functions get a single generic copy (about 138 KB, upper bound).
- Fix the ADD/EQ rule in scalar.rs. This is a speed fix for the 24 functions that always fall back at entry, not a flash fix.

**Stage 1: language rules 1-10 as compile errors.**
- Add unwrap and index-panic opcodes, implement `at`, and package them as UVM38.
- Add the checked simulator mode.
- Fix the roughly 25 existing sites: 10 casts, 4 `any`, 7 kind widenings, about 8 number-to-kind conversions, Fields/Headers, 1 `length` growth.

**Stage 2: typed register table and build-host verifier.**
- The AOT consumes the table and removes guards in this order: entry, property, buffer.
- Delete each function's strict copy once it has no fallback sites left.
- Finally strip the strict machinery from the fixed ABI. Desktop keeps dual emission for budgets for now.

**Stage 3: typed JSON decoding.** One native schema-driven routine replaces sdk/json's Parser and the live.ts scanners.

**Stage 4: performance.**
- Nominal and closed layouts; static class definitions; a typed calling convention; SSA locals without string clones.
- Tick only on loop back-edges, which needs its own policy decision.
- Then opt-level 2.

## Open decisions for the user

1. Lost narrowing: compile error (recommended) or a trap at the use?
2. May `a[a.length] = v` append?
3. Should the checked simulator mode be the default?
4. Desktop budgets: keep dual emission, or exact budget traps in a single native body?
5. Generics: monomorphize or box?
6. Tick policy on the device.

Scratch files were in the scratch folder `sound-types/adv/`; their sources and text results are copied to [sound-type-probes/](sound-type-probes/) (compiled `.uvm` probe packages not preserved):
- adv.mjs, adv2.mjs, adv3.mjs, harness.mjs (probes)
- compile.txt, run.txt, run2.txt (results)
- widen.mjs, widen.txt (the kind-widening scan)
