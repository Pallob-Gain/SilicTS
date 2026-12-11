<!-- SilicTS planning document. Project license not selected. -->

# Strict typing study: runtime guards and the staged flash upper bounds

> Provenance: rendered on 2026-12-11 from the session scratchpad file `sound-types/report-guards.json` (an investigator report of the strict-typing study, 2026-12-11 night). Text is unchanged; only the JSON structure became headings. "measured" flags are the investigator's own. Line numbers refer to commit 448b9fda5 plus the phase-1 edits of that night. `<scratch>/...` names a file in the temporary session folder; such files are evidence not preserved unless [README.md](../README.md) lists a copy.

Used by: design §2.2 (helper-site census), S0.1 (dead strict code), S1c (guards removed), the 1.03 MB upper bound.

## Summary

Static census of out/voice-assistant-device (application.ll, application.uvm, application.uvm.map.json, build/uvm_firmware.map). Declared TypeScript types at each site come from the TS checker, with config.d.ts standing in for config.ts; config.ts was never read. All 225 dual-compiled functions were classified. 167 of them can call their _strict copy from fast code, and 58 cannot.

Fallback sites in fast code:
- 151 entry parameter guards in 94 functions.
- 1,312 async-resume restore guards in 51 functions. 341 of these registers are UInt32 and add range and exactness branches; together that is 2,145 branches to guard_fallback.
- 303 property reloads in 109 functions.
- 26 Buffer index reloads in 9 functions.
- 0 depth fallbacks, because this build has no scalar kernels.
- 3 primitive_reload_trap sites, which already trap.

Main finding: today's kinds come from bytecode operations, not from source types. Every operand of + - * / % === &lt; &lt;= is treated as a number candidate (aot/src/scalar.rs:443-451, 518, 574-581). That creates guards that always fail on string concatenation, string or literal-union equality, `=== null` checks and copies through reused registers.
- 24 functions are verified to run strict on every call: stringValue/numberValue (live.ts:444,525), canvas fillStyle and strokeStyle (`this === fillOwner`), lineCap, lineJoin, fill, clip, ruleFlag, and the TLS/UDP constructors, among others. Their 109,967 B of fast code never runs past the entry guards.
- 25 more functions switch to strict partway through on every run: tick (face.ts:129 `motion.context === null`), audioDelta (live.ts:695 `call.carry !== ''`), raise, lipLevel and Ref.current, among others.

With the user's sound-type rules, every guard class is either proven or becomes a native tag branch or trap. All 225 functions would have zero strict fallbacks. In fixed firmware the budget path is also dead, because DEFAULT_BUDGET is 0, so all 1,028,306 B of strict code (52.1% of the 1,974,556 B of compiled TS) could be deleted. 127,644 B of that is already dead today. That last figure is a byte count from the link map; I have not run anything on the board.

Even the fast copy is mostly runtime-helper calls. Only 24.9% of its bytecode instructions become native ops, and it contains 53,803 helper call sites. 1,379 of its 1,543 calls are `__get_property`/`__set_property`, and 555 of those come from class/decorator setup code. That property traffic is the next thing typed lowering should replace.

Scratch data (not reports), all under `<scratch>/sound-types`:
- per_function.csv
- rows.json
- entry_types.json
- reload_types.json
- prop_types.json
- helpers.json
- sizes.json
- the scripts that produced them: census.py, uvm.py, types.mjs, proptypes.mjs, classify.py

## Items

### 1. Census totals: where a _fast function can leave to _strict (measured)

**Today.** aot/src/lib.rs:280-285: the wrapper @uvm_aot_fn_N calls _fast when uvm_aot_fast_enabled() returns 1 (runtime/src/execution.rs:56-58, budget == 0), otherwise _strict. Fallback sites emitted by aot/src/scalar.rs:
- entry guards: 1433-1441
- async restore guards: 1442-1454
- UInt32 range and exactness checks: 1335
- property and buffer reload-after-effect: 1367-1388, 1586-1589, 1605-1617
- depth: 1491-1513
- guard_fallback: 1624

Counts in application.ll (225 _fast and 225 _strict defines out of 727):
- entry guards: 151 sites in 94 functions (143 number, 8 bool)
- restore: 1,312 registers in 51 async functions; 341 of them are UInt32 loop registers in 40 functions, each adding _valid and _exact branches
- 2,145 branches to %guard_fallback in total (151 + 1,312 + 2×341)
- property reloads: 303 in 109 functions (227 number, 74 bool, 2 u32 primitive)
- buffer reloads: 26 in 9 functions
- depth fallbacks: 0 (no @uvm_aot_kernel_ symbols, so no pure scalar calls)
- primitive_reload_trap: 3 sites, already `ret 2`

Fast code holds 554 calls to its own _strict (225 guard_fallback plus 329 enter_strict continuations). 58 functions have zero fallback sites and 167 have at least one.

**Proposal.** Classify every site by the declared TypeScript type at that position and remove each class with the matching rule below. The end state has no representation guards and no strict copy in fixed AOT firmware. The only runtime checks left are native traps (bounds, unwrap, checked integer conversion, call depth) and catchable decode errors.

**Impact.** Determines which guard classes matter. By function count: property reloads (109 functions), entry guards (94) and async restores (51). By site count: async restores (1,312).

### 2. Root cause: kinds come from operations, so some guards can never pass (measured)

**Today.** input_candidates (aot/src/scalar.rs:432-501) requires Number for both operands of opcodes 4..=11. That includes add, which is also string concatenation, and eq, which is also string, object and null equality. Requirements also flow backward through moves (scalar.rs:483-500). The comment at 429-431 states that annotations are never trusted. read_candidates (scalar.rs:518, 574-581) applies the same rule to property results.

Declared types from the checker:
- 31 entry guards in 27 functions sit on parameters that are not numbers. 24 are verified; 3 are in compiler-generated class-setup functions that could not be mapped to source.
- 43 property reloads in 26 functions sit on non-number fields, plus 17 class-setup key/init reads in 6 functions.

Examples:
- live.ts:444 `'"' + name + '"'` guards `name: string` (fast fn 249: `%guard_2_status = try_get_number`).
- canvas/index.ts:69-71 ruleFlag `rule === 'nonzero'`.
- canvas/index.ts:99-100 fillStyle setter `this === fillOwner` guards `this`.
- tls/index.ts:14 `private handle: NativeHandle`: bytecode fn 37 reuses r23 for the constant 1.0 (pc32, `i++`) and for a copy of handle (pc87).
- face.ts:129 `motion.context === null`.
- live.ts:695 `call.carry !== ''`.
- live.ts:100-101 `signal.wake` / `wake !== null`.
- canvas/index.ts:215 Ref.current getter `this.element !== null`.

**Proposal.** Take candidate kinds from checker types, not from operations.
- A string `+` lowers to a string concatenation.
- `===` against a string, object or null lowers to a string compare, a pointer compare or a tag test.
- Kinds are assigned per value (SSA) so a reused register cannot pass a requirement back to a parameter.

A short-term fix that needs no new type rules: do not require Number for eq/add operands when the other operand is not Number-kind.

**Impact.** Measured statically: 24 verified functions always fall back at entry. Their fast copies (109,967 B) never run past the guard, and every call pays the guard plus a second call. Examples: stringValue and numberValue for each realtime event, canvas fill, clip, fillStyle, strokeStyle, lineCap and lineJoin.

25 more functions switch to strict partway through on every execution, including tick (face animation), audioDelta (audio stream), raise, lipLevel and Ref.current.

Inferred, not observed: these guards fail on every execution. I have not measured how often these functions run on the board.

### 3. Entry parameter guards (E1: declared number or boolean, no default) (measured)

**Today.** 89 sites in 56 functions (guard_scalar at scalar.rs:1313-1315, emitted at 1433-1441). Examples:
- find(from, end) at live.ts:428
- drawEyes(mood, x, y, open) at face.ts:221
- Context.roundRect(x, y, width, height) at canvas/index.ts:165
- bounded(value, minimum, maximum) at sntp/index.ts:36
- level(start, bytes) at sound.ts:22

Each guard is a call to uvm_aot_try_get_number or uvm_aot_try_get_bool on a boxed frame slot.

**Proposal.** Proven away by sound call-site typing, which needs no `any`, upcast-only `as`, contravariant method parameters and typed native or runtime callback descriptors. The step after that is a native calling convention: pass f64/i1 arguments directly instead of through a boxed frame. That removes both the guard and the flush on the caller side.

**Impact.** Measured counts. With the restore stage, 92 functions have zero fallbacks and 244,703 B of strict code are dead (see the staged item).

### 4. Default-valued numeric parameters (E2) (measured)

**Today.** 29 sites in 16 functions. The default-parameter lowering compares the parameter with undefined (eq), which makes it a Number candidate. When a caller omits the argument the slot holds undefined, the guard fails and the whole call runs strict.

Examples:
- Context.emit(op, a = 0, … flags = 0) at canvas/index.ts:92 has 10 guards. Callers such as `this.emit(21, value)` at canvas/index.ts:111 omit 9 arguments.
- tls/udp read/write/send/receive (`maxBytes = 4096`, `timeoutMs = 30000`).
- audio Device.read/write/drain (`timeoutMs = 1000`).
- websocket callbacks 216-222 (client.ts:192-198).

**Proposal.** The parameter's type at entry is `number | undefined`, an Option. For direct calls to a statically known callee, the caller fills in the default (no cost). For indirect calls, the callee does one native tag test and assigns the default; it never falls back. No strict copy is needed.

**Impact.** Measured: 16 functions. Inferred: canvas emit falls back on most calls, since most callers pass fewer than 11 arguments.

### 5. Async resume restore guards, including UInt32 range checks (measured)

**Today.** scalar.rs:1442-1454: on every resume, every native-kind register (not only live ones) runs uvm_aot_register_initialized followed by try_get_*. UInt32 registers also get range and round-trip checks that jump to guard_fallback (scalar.rs:1335).

Totals: 1,312 restored registers in 51 async functions, 341 of them UInt32 in 40 functions. Per resume:
- websocket open (client.ts:159): 117 registers
- reply: 91
- talk: 77
- websocket write (client.ts:216): 68

These guards exist only because a frame can be suspended while running strict code and then resumed in fast code.

**Proposal.** Once there is no strict copy, only typed fast code writes these slots, so the guards are proven. Better still, lower async functions like Rust futures: native locals live in a typed per-function state struct, so there is no box, flush, reload or register_initialized at an await. Definite assignment removes the initialized checks.

UInt32 loop registers are internal facts from range analysis (aot/src/integer.rs:390-457). Parameters and call results never become UInt32 (integer.rs:409-411, 440), so no source-level check is needed. Note that load_scalar's UInt32 branch always jumps to guard_fallback (scalar.rs:1335). It is only reachable from entry and restore guards today.

**Impact.** Measured: 1,312 sites, 1,312 register_initialized calls and 341×2 range/exactness branches. 5 functions have only restore guards and would reach zero fallbacks as soon as strict is gone, even without new type rules (+12,144 B in the staged table).

### 6. Property reload after the generic getter path (P1, P2) (measured)

**Today.** The property bridge (scalar.rs:1341-1365) calls uvm_aot_try_property_scalar. The runtime declines unless the receiver is Value::Object, the key is a string, an own data slot is found through cached_property_slot and the stored kind matches (runtime/src/async_execution.rs:25-139). On decline, __get_property runs and the result is reloaded with a guard that enters strict at pc+1 (scalar.rs:1605-1617).

P1: 208 sites in 78 functions whose declared field type is number or boolean. 174 are interface PropertySignatures and 31 are class PropertyDeclarations. None is an accessor (for example call.size, motion.tick, this.position, c.closed).

P2: 8 sites whose type is `number | undefined` or JsonValue (for example options.timeoutMs at sntp/index.ts:9, fields.message at live.ts:651).

**Proposal.** P1: the declared field type proves the result kind, and getter return types are checked as well, so the reload guard disappears. With fixed layouts the whole helper call becomes one load (see the helper census item).

P2: Option or union values use a native tag test at the use, followed by narrowing. There is no fallback.

An interface field can still be backed by a getter: canvas Ref.current is a getter behind the CanvasRef interface's `current` property. So the type proves the value's kind, not the object's layout (see the gaps item).

**Impact.** Measured: 208 + 8 sites. The P1 stage alone moves 51 more functions to zero fallbacks (92 to 143) and frees another 263,357 B of strict code (244,703 to 508,060).

### 7. Class/decorator setup code (measured)

**Today.** Classes lower through a decorator-capable environment object: keyN/initN/extraN/brandN, plus instanceExtras, staticExtras and classExtras queues walked by runInitializers (compiler/classes.mjs:193-197, 340-405). This happens even for classes without decorators.

Reload sites:
- P4a: 27 `queue.length` reads in 17 functions (number; the guard passes).
- P4b: 17 key/init/element reads in 6 constructors and class definitions, for example Parser_constructor key0..key2 and Device_constructor init0..init3. These values are not numbers, so those guards always fail.

Of the 1,379 property-helper calls in fast code, 442 have no source node (404 in Object_definition_* functions) and 113 are initializer-queue reads at field-declaration lines: 555 in total (40%).

**Proposal.** With sound types and a closed program, a class with no decorators gets a static layout and vtable. Construction becomes struct allocation plus field stores; there are no queues, environment objects or string-keyed defines. Decorators, if kept, are evaluated at compile time.

**Impact.** Measured: 44 reload sites and 555 helper call sites. Each `new Socket()` or `new Device()` currently walks empty initializer queues through __get_property. Inferred: the class-definition functions (Object_definition_*) disappear entirely.

### 8. Buffer index reads (P5), primitive conversions and call depth: checks that stay, as native traps (measured)

**Today.** Buffer index reads use buffer_op 7, which returns undefined past the end. Reload guard: scalar.rs:560-562, 1586-1589. 26 sites in 9 functions, for example `message[index]` in stringValue at live.ts:447 and in escaped. The code bounds-checks against a separate `length` parameter, not message.length.

Checked conversions u8(first) at websocket/client.ts:236 and u32(have) at :313 reload through primitive_reload_trap (scalar.rs:1576-1585, `ret 2`). That path cannot actually be reached once the helper succeeds.

Call depth: 0 fast-code sites here. Ordinary calls trap inside uvm_aot_prepare_call, and uvm_aot_call_depth_trap exists in the runtime.

**Proposal.** Rust index semantics: `buf[i]` checks 0 ≤ i &lt; length and that i is an integer, and on failure takes a cold noreturn trap branch. `buf.at(i)` is the Option form.

Checked integer conversions are language semantics, so keep them as native fptoui range and exactness checks that trap. The input type is known, so there is no helper round trip.

Depth: keep the 32-frame rule as a native counter compare that traps. For call graphs without recursion, prove the bound statically and drop the check, the same way worker stack sizes are computed today.

When a loop guards `i < arr.length` and nothing mutates the array, the bounds check can be removed.

**Impact.** Measured: 26 + 3 + 0 sites. None of them needs a strict copy. Adding this stage takes the zero-fallback count to all 225 functions.

### 9. Dead strict bytes, staged by rule (measured)

**Today.** Firmware map totals for the AOT code: 1,974,556 B of compiled TS.
- Strict: 1,028,306 B. 949,491 B is in separate _strict sections (text 858,039, literal 6,652, and rodata 84,800 of per-pc resume jump tables). About 78,815 B is inlined into 53 wrappers, estimated as wrapper size minus 40 B; a plain wrapper is 40 B in 157 of 172 cases.
- Fast: 906,383 B.
- Wrappers plus 52 single-compiled functions: 118,682 B.

All 53 inlined strict bodies belong to functions with zero fallback sites. Five more zero-fallback functions keep separate strict sections because they are too large to inline: startup 16,314 B, fn101 11,021, fn227 8,391, fn242 6,642, fn257 6,461.

Firmware always passes DEFAULT_BUDGET = 0 (runtime/src/lib.rs:96; platforms/esp32s3/src/lib.rs:1539-1541), so the wrapper's strict_path is never taken.

**Proposal.** Firmware-only rule: a fixed AOT build emits no _strict copy and no wrapper dispatch. Explicit instruction budgets remain only for desktop and test AOT builds.

Cumulative stages; the order is arbitrary and only the final total is order-independent:
- today: 58 functions, 127,644 B
- + restore proven: 63 functions, 139,788 B
- + E1 parameter types: 92 functions, 244,703 B
- + P1 field types: 143 functions, 508,060 B
- + non-number values never guarded, plus static class layout (E4, P3, P4): 194 functions, 913,233 B
- + E2 tagged defaults: 209 functions, 950,206 B
- + union and Option tag checks (P2, E3): 216 functions, 980,165 B
- + buffer bounds trap: 225 functions, 1,028,306 B

**Impact.** Measured from section sizes and guard counts:
- 127,644 B can be removed now with no type-system change.
- 1,028,306 B (52.1%) with the full rule set, plus about 9 KB of wrapper dispatch (6,884 B measured for the 172 separate-strict wrappers, plus an estimated 53×40 B for the inlined ones).

Not measured: the fast copies would also shrink, since guard prologues, restore blocks, reload and fallback blocks and flushes would go.

### 10. Panic form versus Option form: syntax mapping and trap semantics

**Today.** `as`, `<T>x`, `x!` and `satisfies` are all stripped with no check (compiler/library.mjs:16-19 unwrapValue; buffers.mjs:11; regexp.mjs:11). checkAssertion (library.mjs:64-71) only blocks forging native handles. `array[i]` and `record[k]` give undefined on a miss (JS semantics), typed as T because noUncheckedIndexedAccess is off (compiler/index.mjs:63-66).

**Proposal.** Panic form (fatal trap):
- `x!`: tag test that traps on null or undefined; afterwards the type is NonNullable.
- `arr[i]`, `buf[i]`, `typedArray[i]`, `str[i]` reads: integer index and bounds check.
- `arr[i] = v`: index must be in bounds; grow with push; no holes or sparse arrays.
- `record[k]` and `obj.k` on an index-signature type whose value type excludes undefined: presence check.
- Destructuring a non-tuple array: index semantics.
- `!:` fields: compile-time error unless every constructor path definitely assigns the field before `this` is read or escapes. No runtime check.

Option form (`T | undefined`, which must be narrowed):
- arr.at(i), buf.at(i), str.at(i), map.get(k), find, pop, shift
- optional properties `p?: T`
- `Partial<Record<K, V>>[k]`, or any index signature whose value type includes undefined
- `obj?.x`
- `k in rec` or `Object.hasOwn` narrows, after which an index read needs no check

Trap semantics: a panic is a fatal trap. It bypasses catch and finally, gives a bounded diagnostic and takes the reset path. This matches the AGENTS.md rule that fatal VM traps bypass application handlers, and Rust's panic=abort on embedded targets. It also keeps trap branches cold and noreturn, with no landing pads.

Catchable throws are only for external data: typed JSON decode and native failures (Rust's Result).

The interpreter must implement the same traps, which needs new checked opcodes and a new package version (UVM38).

**Impact.** Design decision; nothing measured. Existing code is affected. For example, live.ts:651-676 reads optional JSON fields through an index signature (`fields.message`, `fields.target !== 'client'`). Under the panic rule these must become Option reads or declared optional properties.

### 11. Gaps in the stated rules, with the smallest rule that closes each

**Today.** Compiler options are only `strict: true` (compiler/index.mjs:63). TypeScript remains unsound in ways that would let a guard-free native representation read the wrong bits.

In the sources examined there are no `as any`, no `: any` annotations, and no `x is T` or `asserts` type predicates. Two casts already break the cast rule: canvas/index.ts:208 `as unknown as CanvasRenderingContext2D` and :227 `construct() as CanvasRef<T>`.

**Proposal.** 1. Method parameter bivariance (method shorthand escapes strictFunctionTypes): check every method parameter contravariantly.
2. Mutable array and property covariance (`number[]` assigned to `(number|string)[]`, then push): mutable containers and writable properties are invariant; covariance only through readonly.
3. Optional-property width hole (`{a?: number}` to `{}` to `{a?: string}`): a value is assignable to `p?: T` only if its type declares p with a type assignable to T, or it is a fresh literal.
4. Constructors: no reading `this` fields, calling methods or letting `this` escape until every field is definitely assigned (Rust struct initialization).
5. User type predicates (`x is T`, `asserts x is T`): allow only bodies the checker itself proves by narrowing, otherwise reject.
6. `any` from lib and SDK .d.ts files (JSON.parse, console.log and others): reject any expression whose type contains `any`; redeclare those library entries with `unknown` or generics.
7. Extracting a method that uses `this` as a value: compile error, or lower it to a bound closure.
8. Generics: monomorphize per instantiation within a bound; otherwise a uniform tagged box, where use sites test tags and never fall back.
9. Structural interfaces: width subtyping and accessor-backed fields (CanvasRef.current) mean a type proves the result kind, not a fixed offset. Use whole-program layout per interface when every implementer is a plain data shape, otherwise a typed itable (like Rust dyn Trait).
10. JSON: besides a missing required field, a present field of the wrong type, a null in a non-nullable field, a non-integer or out-of-range value for an integer kind, and an undiscriminated union are decode errors too. Decodable unions need a literal discriminant or a JSON-kind split.
11. `x!` is erased today: it must emit a trap.

**Impact.** Design. The cost to existing code is small: the two canvas casts, plus removing JsonValue in live.ts in favour of declared event interfaces.

### 12. What fast code still does through runtime helpers (next targets for typed lowering) (measured)

**Today.** Fast code contains 53,803 helper call sites. Only 24.9% of the 23,167 bytecode instructions in dual-compiled functions become native ops; 17,404 effect ticks remain. MOVE (11,085) and CONST (4,892) make up 69% of those instructions.

Helper counts in fast code:
- Control: tick 17,404; checkpoint 5,768.
- Frame traffic: move 8,534; const 3,037; set_number 3,635; set_bool 887; try_get_number 1,406; try_get_bool 376; register_initialized 1,312.
- Calls: prepare_call and finish_call 1,543 each. Of those, 1,004 target __get_property and 375 target __set_property; only 164 target application functions. Bridge calls: try_property_call 1,076, try_property_scalar 303.
- Dynamic ops: condition 602, add 275, eq 238, lt 153, not 92, le 59, sub 49, mul 33, div 21, mod 8.
- invoke_method 212, invoke 82, closure 180, cell_get 337, cell_set 47, cell 49.
- value_op 789: SET 203 (one per object-literal field, library.mjs:198-211), OBJECT/ARRAY 130 (only 7 use packed record layout 208), DEFINE 111, string methods 82, Math 46, Number.isFinite/isNaN/parse 20, class/proto 43, direct GET 39, array methods 28.
- Other: native_call 110, buffer_op 154, await 108, catch 190, throw 90, new_error 69.

Receivers of the 1,379 property-helper calls:
- class/decorator setup code: 555
- interface-typed data: 495 (328 get, 167 set)
- method values read before invoke: 148 (this 119, interface 24, class 5)
- this.field: 106
- object-literal types: 45
- index-signature records: 15
- arrays: 14

**Proposal.** Order of replacement:
1. Fixed layouts. Static class shapes with direct field loads and stores; whole-program interface layouts or itables; struct-literal allocation instead of OBJECT plus per-field SET. Covers about 1,200 helper calls.
2. Direct calls for this.method and final class methods; typed closures with captures in a struct instead of cells. Covers 148 method lookups, 294 invokes and 433 cell operations.
3. Native SSA locals with a native calling convention. Removes most move, const, set_* and try_get calls.
4. Typed operators: native f64/i1 ops, string helpers for string + and ===, pointer or tag compares for object and null. Math and isFinite become LLVM intrinsics.
5. native_call becomes a direct call through the typed descriptor ABI.
6. Ticks only at loop back-edges and calls, with pc recovered from static tables.

**Impact.** Measured counts. Item 6 changes the AGENTS.md watchdog and cancellation policy, so it needs a separate decision; the rule against silently removing checks from infinite loops still applies.

### 13. Typed JSON decode replaces JsonValue and the hand-written scanners

**Today.** live.ts scans raw Buffers with find, stringValue, numberValue and escaped (live.ts:428-530), and parses small events into JsonValue (live.ts:611-620, 648-680). This gives:
- E3 guards on `error: JsonValue` and `delegation: JsonValue` (`error !== null`), which fail for any non-number JSON value.
- P2 reloads on fields.message and fields.target.
- Permanent fallback in stringValue and numberValue through `'"' + name + '"'`.

AGENTS.md keeps the built-in JSON.parse failure fatal and puts recoverable parsing in @silicts/json.

**Proposal.** Use `JSON.parse<T>()` or `decode<T>()` with a decoder generated per declared type. It skips undeclared fields without building them, checks the kind of each declared field and throws a catchable error on a missing required field or a wrong kind. Optional `p?: T` fields become Option.

Unions need a literal discriminant (for example `type`). Bounds come from the existing parser limits.

**Impact.** Not measured. Inferred: it removes the E3/P2 sites and the permanent fallback in stringValue and numberValue, and could replace the hand-written scanners while skipping audio-delta payloads as cheaply as they do.

### 14. AGENTS.md rules that must change

**Today.** AGENTS.md currently says:
- UVM34: "assertions never prove a field type".
- AOT ABI v8: "Native intermediates may stay unboxed only after an exact runtime-kind guard; failed guards must never replay effects", "interface assertions never prove representation", "Do not trust source assertions as optimization proofs", and "Explicit instruction budgets retain the strict per-instruction path".
- UVM24: "Source assertions never establish numeric representations".
- scalar.rs:429-431 and 503-505 repeat "Source annotations are never trusted".

**Proposal.** Replace these with one rule:

> Checked SilicTS types define representation. The language is the sound subset: no `any`, `as` only for upcasts, checked `!` and indexing, verified type predicates, invariant mutable containers, contravariant methods, definite field initialization, typed JSON decode and typed native descriptors. Fixed AOT firmware emits no representation guards and no strict copies. The remaining runtime checks are native traps (bounds, unwrap, checked integer conversion, call depth) or catchable decode errors. Explicit instruction budgets exist only in desktop and test AOT builds.

Keep "never trust unchecked assertions": under these rules no unchecked assertions exist.

**Impact.** Policy change only.

## Open questions (as asked then; see the README for the user's decisions)

- Desktop and test AOT builds use explicit instruction budgets, which need the exact per-instruction strict path. Should those builds keep a strict copy behind a flag, or should budgets become desktop-interpreter-only, so the AOT has a single native emitter?
- Panics (`x!`, out-of-bounds index, missing record key) are proposed as fatal traps, as in Rust panic=abort. Does the user want any of them catchable by try/catch? Making them catchable adds landing pads and keeps finally edges on every check.
- Structural interfaces: should fixed layouts come from whole-program analysis of every implementer (closed world, as in fixed AOT), or from typed itables? Accessor-backed fields such as CanvasRef.current and width subtyping both prevent plain field offsets.
- Generics: monomorphize each instantiation within a bound, or use a uniform tagged box for T?
- Typed JSON decode: is a wrong-typed present field (string where number is declared) also a throw (assumed yes)? Must decodable unions carry a literal discriminant? Should the decode error be catchable, unlike today's fatal built-in JSON.parse?
- Decorators: if classes keep decorator support, can decorators be evaluated at compile time so decorator-free classes have no runtime setup code? That code accounts for 555 of the 1,379 property-helper calls in fast code.
- Index values typed `number`: should a fractional index trap (proposed), or is an integer index type required at index sites?
- Execution control: is it acceptable to keep ticks only at loop back-edges and calls? Fast code has 17,404 per-instruction tick calls and 5,768 checkpoints today. Pc diagnostics would come from static tables instead of uvm_aot_tick.
- Three entry guards could not be mapped to a source parameter: Object_definition_90 capture r0, Context_constructor r6 (bool), and Device_constructor r2 (arity 3 against 3 declared parameters plus a capture). They were counted as always-failing class setup code. Confirming this needs a register-to-parameter dump for synthesized class constructors.
- A quick win before any type change: firmware could drop the 127,644 B of strict code for the 58 functions that already have zero fallback sites, and the input_candidates eq/add rule could be fixed so the 24 always-failing functions stop falling back. Should these land first, separately from the type-system work?
