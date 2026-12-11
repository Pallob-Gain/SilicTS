<!-- SilicTS planning document. Project license not selected. -->

# Strict typing study: soundness holes and the migration list

> Provenance: rendered on 2026-12-11 from the session scratchpad file `sound-types/report-holes.json` (an investigator report of the strict-typing study, 2026-12-11 night). Text is unchanged; only the JSON structure became headings. "measured" flags are the investigator's own. Line numbers refer to commit 448b9fda5 plus the phase-1 edits of that night. `<scratch>/...` names a file in the temporary session folder; such files are evidence not preserved unless [README.md](../README.md) lists a copy.

Used by: S1a (rejection fixtures, the list of about 25 sites to migrate: casts, `any`, kind widenings, `Fields`/`Headers`).

## Summary

Soundness audit of the SilicTS TypeScript subset. This was a read-only investigation: no repository edits, no firmware build, no simulator run. Evidence comes from three sources:
- Compile-only probes against compiler/index.mjs. 60 small programs; 48 were accepted.
- A TypeScript AST/checker scan of examples/, sdk/ and hardware/. 194 files, 0 diagnostics. Every examples/*/config.ts was replaced by its config.example.ts and never read.
- Pattern counts in out/voice-assistant-device/application.ll.

Scratch tools are in `<scratch>/sound-types/`: scan.mjs (results in scan-counts.json and scan-where.json), flags.mjs, disasm.mjs and silic-probe*.mjs.

Today the compiler runs TypeScript 5.9.3 in strict mode (compiler/index.mjs:62-65) and then erases types. `as`, `<T>`, `!` and `satisfies` all emit no instructions (library.mjs:16-20, index.mjs:1571). The compiler adds only three checks of its own: SDK handles cannot be forged by a cast (library.mjs:62-69), numeric-kind casts (primitives.mjs:212-216), and native argument kinds (index.mjs:1171-1186). Nothing rejects `any`.

What keeps the VM safe today is dynamic checking:
- Every operation checks its operand kinds. For example, adding `undefined` fails with a fatal "expected a number" (runtime/src/lib.rs:333-342).
- Every read of a u8/u32/f32-typed expression re-emits a checked PRIMITIVE conversion. Measured: a 3-statement u8 function compiled to 7 conversions.
- The AOT re-infers kinds from untyped bytecode and deliberately ignores annotations (aot/src/scalar.rs:429-431, 503-505). That is why each function gets a strict fallback copy.

Measured in the voice-assistant IR: 151 entry guards, 1,312 async-restore guards, 332 property/buffer/primitive reload guards, 341 number-to-u32 exactness conversions and 4,534 flushes into boxed registers. Fast code still makes 8,534 `move` and 3,037 `const` runtime helper calls on boxed values.

Every way strict TypeScript lets the run-time kind differ from the static type was confirmed against this compiler:
- `any`, including `any` supplied by the TypeScript standard library: JSON.parse, Object.create, Array.isArray, Promise rejection reasons, and the Iterator/Generator/Map defaults.
- Downcasts and `as unknown as`.
- `!`, and `!:` on fields and variables.
- Fields read before the constructor assigns them.
- Index reads past the end or for a missing key. Arrays give undefined; binary views give null.
- Holes from `length` growth.
- Spread of optional properties.
- Method-parameter bivariance and generic class variance. `Signal<Dog>` and `Shared<Dog>` were accepted as `Signal<Animal>` and `Shared<Animal>`.
- Covariant arrays and mutable properties, readonly-to-mutable (including Frozen), and widening of discriminant fields.
- Narrowing that survives calls, getters and closures.
- Type predicates and assertion functions that lie.
- Overloads whose implementation returns a different type.
- Numeric enums assigned from a plain number.
- The optional-parameter laundering trick.
- Setter-only reads and getter-only writes.
- Object.assign from a class instance (methods typed, but missing).
- Object.setPrototypeOf, object literals typed as classes, and extracted methods.
- Native 'value' results whose shape is only declared, plus `httpInfo: Promise<any>`.
- setTimeout's `any[]` callback arguments.

The existing code barely uses the unsound constructs:

| Construct | Count in examples/ and sdk/ |
|---|---|
| Unsafe casts | 10 (8 in the SDK) |
| `!` | 2 |
| Explicit `any` | 4, all in SDK .d.ts files |
| Expressions typed `any` | ~18, mostly from the standard library |
| Covariant or readonly aliasing sites | 0 |
| Method-bivariance reliance | 0 |
| `!:`, predicates, asserts, enums, delete, Object.assign, JSON.parse, extracted methods | 0 each |
| Overload sets | 1 |
| Implicit number-to-kind conversions | 8 |

Turning on exactOptionalPropertyTypes adds 0 errors and noImplicitReturns adds 0. noImplicitOverride adds 1.

Conclusion: a sound subset is achievable without making the language unpleasant. Most of the work is in the compiler, not in user code.

The hard constructs are:
1. A custom assignability check. Methods must be contravariant, mutable fields and array elements invariant, and readonly not assignable to mutable. TypeScript has no hook for this, so it is a pass over every assignment site (or a patched TypeScript).
2. Narrowing invalidation. 39 narrowed property-path reads and 10 closure-assigned `let` reads need audit or a checked re-read.
3. Rust-style index semantics. SDK dictionary types (Fields, Headers) must become `| undefined`. Out-of-range reads now trap at the read.
4. Structural typing. Soundness fixes value kinds but not object layout, so property lookups stay dynamic unless classes become nominal and layouts closed-world.
5. Generics representation (monomorphize or box).
6. A specification for typed JSON decode.
7. The architecture change that makes any of this pay off. The compiler must emit verifier-checked register types, and AGENTS.md's "never trust source assertions" becomes "trust verified types; casts are only upcasts". Without that, the AOT cannot drop its strict copies.

Recommended failure semantics:
- A failed `!`, out-of-range index, missing non-optional dictionary key, or failed numeric conversion is a fatal trap (Rust panic=abort). This matches AGENTS.md's fatal-trap rules and needs no exception edges.
- Bad external data (JSON decode, native-schema mismatch) is a catchable Error.

## Items

### 1. Baseline: tsconfig, compiler strictness, type erasure (measured)

**Today.** compiler/index.mjs:62-65 uses strict:true, allowJs, checkJs, ES2022 lib. noUncheckedIndexedAccess, exactOptionalPropertyTypes, noImplicitOverride and noImplicitReturns are off; tsconfig.json matches. Any TS diagnostic fails the build (index.mjs:94-101). TS 5.9.3 strict already covers noImplicitAny, noImplicitThis, strictNullChecks, strictFunctionTypes (property form only), strictPropertyInitialization, useUnknownInCatchVariables and strictBuiltinIteratorReturn. JS files need JSDoc: a probe got TS7006 for an untyped JS parameter. The compiler's own extra checks are only: SDK handles cannot be forged by assertion (library.mjs:62-69), numeric-kind casts (primitives.mjs:212-216), explicit Number() at kind-to-number boundaries (primitives.mjs:84-100), and native argument kinds (index.mjs:1171-1186). Bytecode carries no types (bytecode.mjs:181-186). The AOT re-infers kinds and says annotations are never trusted (aot/src/scalar.rs:429-431, 503-505).

**Proposal.** Keep strict and turn on exactOptionalPropertyTypes, noImplicitOverride and noImplicitReturns. Do NOT turn on noUncheckedIndexedAccess; use Rust panic indexing instead (see the index item). Add a SilicTS soundness pass after the TS check that enforces the rules below. Emit per-register static types into the package and have the loader/verifier check them, as Wasm validation does. Change AGENTS.md from 'never trust source assertions' to 'trust verifier-checked types; type assertions are upcasts only'.

**Impact.** New diagnostics measured on examples/sdk/hardware (194 files): exactOptionalPropertyTypes 0, noImplicitReturns 0, noImplicitOverride 1 (examples/classes/meter.ts:22), noPropertyAccessFromIndexSignature 56 (55 are target.pins.*), noUncheckedIndexedAccess 170 (130 examples, 40 sdk).

### 2. any (explicit, implicit, and supplied by the TypeScript standard library) (measured)

**Today.** Never rejected. library.mjs:54 treats Any as an ordinary object and async.mjs:93 as callable. Probes accepted: `let v: any`, any into number arithmetic, `v?.a?.b` on any, a decorator returning any, `catch (e: any)`. Repo declarations: sdk/net/native.d.ts:18 `httpInfo(): Promise<any>` (used as both AddressInfo and Metadata, sdk/http/index.ts:237,244); sdk/timers.d.ts:3,5 callbacks `(...arguments_: any[])` (a probe passing `(x: number) => x + 1` to setTimeout was accepted, so x is undefined at runtime); sdk/ui.d.ts:24. Standard-library sources (not counted above): JSON.parse returns any (lib.es5.d.ts:1163), Object.create returns any (188), Array.isArray narrows to any[] (1520; a probe narrowed unknown to any[] and was accepted), Promise rejection reasons are any (1544/1557, es2020.promise:26), Iterator/Generator default TReturn/TNext to any (es2015.iterable:41, es2015.generator:21), and `new Array(n)` and `new Map()` produce any elements.

**Proposal.** Compile error for `any` wherever it appears after alias and generic resolution, including JSDoc. Ship a SilicTS standard library (noLib plus its own lib .d.ts) that uses unknown or exact types: JSON.parse returns unknown (or the typed decode), `Object.create(null)` returns an empty dictionary type, `Array.isArray(x): x is unknown[]`, rejection reasons unknown, Iterator/Generator TReturn=undefined and TNext=undefined, and `new Map()`/`new Array(n)` require type arguments or a fill. Split httpInfo into two typed bindings. Declare setTimeout/setInterval callbacks as `() => void`.

**Impact.** Expressions typed any in examples/sdk: 18. These are 9 `Object.create(null)` dictionary initialisers (sdk/http, sdk/json/index.ts:153, sdk/web/index.ts:15), 2 `await native.httpInfo`, 5 rejection reasons (examples/music/main.tsx:367, music/playback.ts:20-21, voice-assistant/live.ts:313,340), and 1 `new Array(n).fill('')` (examples/music/main.tsx:44, used at :115). There are 4 explicit `any` keywords, all in SDK .d.ts files. No user code changes beyond those 4 example files.

### 3. Type assertions: `as`, `<T>`, `satisfies`, `as const` (measured)

**Today.** Erased. compileExpression calls checkAssertion and then unwrap (index.mjs:1571; library.mjs:16-20). Disassembly: `const b = a as B; return b.y` emits no check, then a dynamic CALL to `__get_property`. Probes accepted: downcast class `as`, `s as unknown as P`, `<P>u` inside a function, and `xs[0] as T` (generic). `as u8` on a different kind is rejected (primitives.mjs:212-216). `satisfies` is erased and is sound.

**Proposal.** Allow `e as T` only when typeof e is assignable to T under the SilicTS relation (see the variance item), or for `as const`. Downcasts, casts from unknown, `as unknown as T` and casts to a type parameter become compile errors. Narrowing must use typeof, instanceof, a discriminant, `in`, or a verified predicate. The SDK replaces its casts with typed generic native bindings, for example `NativeThreadHandle<T>` returning `Frozen<T>`, or `createRef<T>` returning a typed handle.

**Impact.** Measured casts in examples/sdk: 6 upcast/identity (keep), 4 `as const` (keep), 4 downcasts (sdk/canvas/index.ts:227, sdk/thread/index.ts:112 and 136, examples/music/canvas.ts:184 ArrayBufferLike to ArrayBuffer), 4 downcasts from unknown (sdk/thread/index.ts:19, 56, 109, 131), 2 `as unknown as` (sdk/canvas/index.ts:208, examples/wifi-server/live.ts:16), 0 angle-bracket. 10 sites need rewriting: 8 in the SDK, 2 in examples.

### 4. Non-null `!` as Rust unwrap() (measured)

**Today.** Erased (library.mjs:16-20). Disassembly: `m.get('k')! + 1` emits MAP_GET and then ADD with no check. A missing value fails later at the first kind-checked operation (fatal 'expected a number', runtime/src/lib.rs:333-342), or flows on silently into stores, strings or comparisons.

**Proposal.** Lower `e!` to a tag test plus a fatal trap that reports the source location; the result type is NonNullable. The AOT treats the trap as noreturn, so there is no catch edge. A `!` on a type that cannot be null or undefined is a compile error. This matches AGENTS.md: operand traps bypass catch/finally.

**Impact.** 2 sites: examples/music/compressed.ts:119 and examples/video/main.tsx:20. Cost is one compare and branch per use.

### 5. Definite assignment `!:`, field initialisation order, `this` escape (measured)

**Today.** A field without an initializer is set to undefined when the instance is created (classes.mjs:398-401). Probes accepted: `x!: number` read; `let x!: number` read; a constructor calling a method that reads a field before assigning it; a base constructor calling an override that reads a derived field. TS strictPropertyInitialization only checks that the constructor assigns the field at some point.

**Proposal.** Compile error for `!:` on fields and `let x!:`; Rust has no uninitialized fields. Use Swift-style two-phase initialisation: until every non-initialized field is definitely assigned, a constructor may only write fields. No `this.method()` calls, no passing or capturing `this`, no reading unassigned fields. Base constructors must not call overridable methods. Field initializers may not call methods.

**Impact.** 0 `!:` sites. 0 constructors call `this` methods. 18 constructor-assigned fields (2 examples, 16 sdk) are unaffected.

### 6. Index reads on arrays, strings, tuples and binary views; holes and growth (measured)

**Today.** `arr[i]` goes through `__get_property` / VALUE GET (library.mjs:91-105, 379-385). Out-of-range reads and holes return Undefined (runtime/src/values.rs:961-969). Binary views and PackedArray return Null when out of range (runtime/src/buffers.rs:404-418; compiler comment primitives.mjs:268-270), although typed number or u8. String index reads use VALUE GET. Probes accepted: `const n: number = a[5]`, `const v: u8 = packed[5]`, string index past the end, `a.length = 3` followed by a read, and `a[5] = 2` creating holes. Index `number` values are not integer-checked statically; the AOT guards number-to-u32 exactness and -0 (aot/src/scalar.rs:1333-1337).

**Proposal.** Follow Rust's split. `a[i]` on Array, string, typed array, PackedArray, Buffer or SerialBuffer is panic indexing: bounds check, fatal trap, typed T. The Option form is `a.at(i)`, already typed `T | undefined` in the lib. Tuple reads with literal indices need no check. A `number` index is checked as integral and 0 &lt;= i &lt; length in one fused check, so there is no separate exactness guard; integer-kind indices only compare. Index writes require i &lt; length (append via push; whether i === length is allowed is an open question). Growing via `length =` is a compile error. `new Array(n)` must be filled. Holes in literals are typed `T | undefined`, which is fine.

**Impact.** Measured index reads:
- Array: 54 (32 examples, 22 sdk).
- Binary views: 111 (85 examples, 26 sdk; Buffer 52, PackedArray 24, other typed arrays 35).
- String: 14 (sdk).
- Tuple with literal index: 6.

Index types: plain `number` 144 (96 examples, 48 sdk), integer kinds 21. Option-style uses that rely on out-of-range undefined from arrays: 0. Array growth: 1 (examples/native-calls/main.ts:41). Code that silently tolerated undefined will now trap at the read.

### 7. Dictionary (index-signature) reads, property reads via an index signature, Map.get (measured)

**Today.** `dict[key]` returns undefined for a missing key (an index-signature probe was accepted). SDK dictionaries are typed without undefined (`Fields { [name: string]: string }`, sdk/http/encoding.ts:5; `Headers`, sdk/http/client-core.ts:5 and sdk/websocket/client.ts:22), yet code reads them Option-style: `?? ''` at sdk/http/index.ts:34 and 61, examples/wifi-server/routes.ts:12 and 15; `=== undefined` at sdk/http/client-core.ts:69, 74, 148 and examples/music/compressed.ts:15. `target.pins.X` resolves through an index signature. Map.get is typed `T | undefined` and lowered to MAP_GET (collections.mjs:101), which is sound.

**Proposal.** Decide by type. If the value type excludes undefined, a missing key is a fatal trap. If it includes undefined, the read is the Option form and does not trap. Change Fields/Headers to `{ [name: string]: string | undefined }` (or Map). `Map.get` stays Option and `map.get(k)!` is unwrap. The builder generates an exact per-target pins interface with no index signature, so a mistyped pin name is a compile error.

**Impact.** 13 dictionary element reads (3 examples, 10 sdk). 51 property reads via an index signature (50 examples, almost all target.pins.*; 1 sdk). 8 Option-style sites keep working once the SDK types change. 1 Map.get site (sdk/canvas/index.ts:20), already Option-style.

### 8. Optional properties, exactOptionalPropertyTypes, object spread (measured)

**Today.** exactOptionalPropertyTypes is off. A probe was accepted: `{ a: 1, ...p }` with `p: { a?: number } = { a: undefined }` typed `{ a: number }`, but a is undefined at runtime. Spread copies own enumerable properties (library.mjs:264-292). TS already drops class methods and accessors from spread types.

**Proposal.** Turn on exactOptionalPropertyTypes. Represent optional fields as an explicit absent/`T | undefined` tag, or a presence bit in fixed layouts.

**Impact.** 0 new TS errors (measured). Optional properties: 1 examples, 77 sdk, 165 sdk .d.ts. Object spreads: 1 (sdk/canvas/index.ts:155, plain object).

### 9. Method parameter bivariance and generic class variance (measured)

**Today.** strictFunctionTypes exempts methods. Probe accepted: an interface method `run(a: A)` implemented by `run(b: B)` and called with an A. Probe accepted with the real SDK: `const animals: Signal<Animal> = new Signal<Dog>(); animals.signal({ name: 'cat' })` and `const sa: Shared<Animal> = new Shared<Dog>(...); sa.value = { name: 'cat' }`, then `sd.read().bark`. Signal, Shared and SignalQueue (sdk/thread/index.ts:51-67, 99-138) are covariant because their writers are methods or setters.

**Proposal.** Add a SilicTS relation check: method and setter parameters are contravariant (methods treated like function-typed properties); mutable members are invariant. TS has no flag for this, so either a post-check pass visits every assignability site (assignment, argument, return, initializer, object-literal property, array element, spread, destructuring default, JSX prop, implements/extends override, generic inference) or a patched TS relation is used.

**Impact.** 168 method-shorthand declarations (11 examples, 71 sdk, 86 sdk .d.ts) and 1 override (examples/classes/meter.ts:22, same parameter types). Measured reliance at assignment, argument and return sites: 0. The one hit is a false positive (optional vs default parameter, sdk/websocket/client.ts:151). The thread generics become invariant, which is the intended fix.

### 10. Covariant arrays, mutable property covariance, readonly-to-mutable (Frozen), discriminant widening (measured)

**Today.** Probes accepted: `const as: A[] = bs; as.push(new A())`; `{ kind: 'a' }` passed as `{ kind: string }` and then `kind = 'b'` while the caller still holds the narrowed type; `Readonly`/interface readonly assigned to a mutable type and written; `Frozen<P>` passed to a function taking P and written. runtime/src/frozen.rs:8 and 25 reject writes to received thread data at run time (fatal); frozen.rs:8 says such writes are compile errors in the SDK, but TS lets them through.

**Proposal.** Array elements and mutable properties are invariant, except when the source is a fresh literal or `new` expression (no alias exists). readonly or getter-only members are not assignable to mutable members. ReadonlyArray stays covariant. Discriminant fields should be readonly, which is now enforced, so tag narrowing is sound.

**Impact.** Measured alias sites in examples/sdk (scanner validated against a probe file): covariant arrays 0, covariant mutable properties 0, readonly-to-mutable 0.

### 11. Flow narrowing invalidation: property paths across calls/awaits, getters, closures (measured)

**Today.** TS keeps narrowing of `o.x` across function calls and awaits, and of a `let` across calls to closures that assign it. Probes accepted: `if (o.x !== null) { mutate(); o.x.length }`; a getter returning `'a'` then null; a closure setting `s = null` between the check and the use. The compiler re-reads the property every time (dynamic GET), so the narrowed read can see null.

**Proposal.** Narrowing counts as a proof only for const locals and parameters that are never reassigned, and for property paths or closure-assigned lets when the compiler's effect analysis shows no call, await or assignment between the test and the use that could write that path. Otherwise, either (a) compile error 'bind it to a const first' (Rust-like), or (b) the compiler inserts an unwrap trap at the use. Getter reads never narrow.

**Impact.** 39 narrowed property-path reads (19 examples, 20 sdk). 0 through getters. 10 narrowed reads of closure-assigned lets (sdk, e.g. sdk/canvas/index.ts:20-24, sdk/ssr/index.ts:74, mostly safe after the assignment). Real cross-call cases include sdk/canvas/index.ts:215 and sdk/video/index.ts:21 (`this.element !== null && this.element.__mounted() ? this.element : null`). Many hits are boolean-literal narrowing, which is harmless for representation.

### 12. User-defined type predicates and assertion functions (measured)

**Today.** The body is unchecked. Probes accepted: `function isNum(v: unknown): v is number { return true }` and `asserts v is number` with an empty body.

**Proposal.** An explicit `x is T` must agree with the predicate TS 5.5 can infer from the body: in the true branch, the flow type of x must be assignable to T. For `asserts x is T`, the flow type of x at every normal exit must be T (body pattern `if (!(test)) throw`). Unverified predicates are allowed only in trusted SDK .d.ts files for native intrinsics.

**Impact.** 0 in examples/sdk .ts. 1 trusted declaration (sdk/buffer.d.ts:72 Buffer.isBuffer).

### 13. Overloads (measured)

**Today.** The implementation is checked only against its own signature. Probe accepted: overload `f(x: number): number` whose implementation returns a string.

**Proposal.** In user code, every overload's return type must be a supertype of the implementation's result for those parameters. The cheap rule: overloads may only refine parameters, and the implementation's return type must be assignable to each overload's return type. Otherwise compile error, or forbid overloads outside trusted SDK intrinsics.

**Impact.** 1 overload set (sdk/fs/index.ts:154-155 readFile, string vs Buffer by encoding). 15 overloaded .d.ts declarations are trusted.

### 14. Numeric kinds (u8..u64, i8..i64, f32, f64, usize, isize vs number), NaN and -0 (measured)

**Today.** The brands are optional phantom properties (sdk/primitives.d.ts:7-30), so TS accepts number to u8 and number[] to u8[]. The compiler adds its own kind inference (primitives.mjs:105-126) and emits a checked PRIMITIVE conversion at typed destinations and at every typed read (primitives.mjs:271-273). Disassembly of a 3-statement `small(v: u8)`: 7 conversions plus 1 typed add. The runtime conversion accepts Primitive, Number or String and fails fatally (runtime/src/primitives.rs:168-221). Probes accepted: `const b: u8 = n` where n is 300.5 (traps at run time), `const bs: u8[] = ns` (traps at the read). `as u8` on a different kind is rejected. NaN and -0 are kept for number; the AOT's u32 speculation checks for -0 (scalar.rs:1333-1337).

**Proposal.** Make kinds first-class in the SilicTS checker. Implicit conversion only from in-range literals. A non-literal number to a kind requires `u8(x)` (checked, fatal: Rust try_from().unwrap()). A kind to number requires Number() (already enforced). u8[] and number[] are distinct types. Arithmetic on kinds is typed by SilicTS rules, not TS's `number`. Identity conversions disappear from the bytecode (typed registers). `number` stays IEEE f64 natively; an integer representation is used only after a static integrality proof such as an induction variable, never speculated.

**Impact.** 8 implicit number-to-kind sites need an explicit conversion (examples/loop/main.ts:5; music/canvas.ts:167; music/screens/player.tsx:60 (2); music/screens/playlist.tsx:39; music/main.tsx:138, 489, 502). 41 sites where TS types arithmetic on kinds as number while SilicTS infers the kind (formalize, no source change). 215 kind annotations and 108 conversion calls are unchanged. Removes the 341 number-to-u32 exactness sites in the voice-assistant IR.

### 15. Unions, intersections, unknown, instanceof, structural typing, enums (measured)

**Today.** Runtime values are a tagged enum (runtime/src/lib.rs:120-161), so unions work dynamically. instanceof walks the prototype chain (classes.mjs:498-501). Object.setPrototypeOf and Object.create are supported (library.mjs:586). Probes accepted: an object literal typed as a class (instanceof false at run time); setPrototypeOf followed by instanceof; `Object.assign({}, new D()).bark()` (typed D, no method); a plain number assigned to a numeric enum (enums lower to runtime objects, compiler/enums.mjs). Array.isArray on unknown gives any[].

**Proposal.** A union uses a tagged representation, and a narrowing test is an explicit branch in the program, not a guard. `unknown` is allowed and narrows only via typeof, instanceof, `Array.isArray` (to unknown[]) and `in`. Make classes nominal for instanceof and layout: reject object literals or structural values where a class type is expected, and forbid setPrototypeOf and Object.create with a non-null prototype. A numeric enum from a number requires a checked conversion. Object.assign accepts only plain-object sources.

**Impact.** 230 union types (45 examples, 94 sdk, 91 .d.ts); 25 object-plus-primitive unions (sdk); 21 instanceof; 46 typeof; 5 Array.isArray (all on JsonValue, fine). 0 setPrototypeOf, 0 Object.assign, 0 enums, 0 object literals typed as classes.

### 16. Getters and setters with accessor-dependent types (measured)

**Today.** Reads call `__get_property`, which checks for accessors on every read (library.mjs:91-105). Probes accepted: reading a setter-only property typed as number (undefined at run time); a getter-only class assigned to a mutable `{ y: number }` and written. TS 5.1 allows unrelated get/set types, which is sound for reads.

**Proposal.** A setter-only property cannot be read (compile error). A getter-only property is readonly in the relation check. Accessor reads never narrow. In a closed world, call the getter directly when the receiver's class is statically known.

**Impact.** 16 getters (1 examples, 15 sdk), 9 setters, 0 setter-only.

### 17. Methods extracted from their receiver; `this` in callbacks (measured)

**Today.** noImplicitThis rejects an untyped `this` in function expressions (probe got TS2683). `const f = c.get; f()` was accepted: `this` is undefined at run time, which is a fatal operand trap rather than a type confusion.

**Proposal.** Compile error when a method that uses `this` is used as a value without a call or `.bind` (or bind it automatically when extracted).

**Impact.** 0 extracted methods. 1 function expression with an explicit `this:` parameter (examples/classes/decorators.ts:10).

### 18. Generics and constraints (measured)

**Today.** Erased; values stay tagged. A probe was accepted: `xs[0] as T` returning a string as a number. Generic defaults supply any (Iterator, Generator, `new Map()`). One SDK generic cast (sdk/ssr/index.ts:20 `copy as P`, classified as an upcast).

**Proposal.** With no `any`, no downcasts and the variance rules, generic instantiation is sound. For native code, either monomorphize by representation class (f64, each integer kind, bool, reference) or pass T as a uniform tagged box that the caller unboxes without a check, because the caller statically knows T.

**Impact.** 25 type parameters in examples/sdk .ts (3 examples, 22 sdk, 4 of them constrained) plus 21 in .d.ts.

### 19. Decorators replacing methods (measured)

**Today.** Modern decorator lowering (classes.mjs:240-282) checks at run time that a replacement is callable. TS checks the replacement's type only when the decorator is typed. A probe was accepted: an any-returning decorator turned a number method into one returning a string.

**Proposal.** Covered by the no-any rule. Decorators must be typed so TS checks `(value: T, ctx) => T | void`. The startup-only callable check can stay.

**Impact.** 3 decorators (examples/classes/meter.ts:5, 8, 12), all typed.

### 20. JSON: built-in JSON.parse and @silicts/json (measured)

**Today.** Built-in JSON.parse lowers to VALUE op 129 (library.mjs:584), returns any, and fails fatally; 0 uses in examples/sdk. tryParse (sdk/json/index.ts:4-9, 186-193) returns a JsonValue tree. Consumers hand-validate and then cast: examples/wifi-server/live.ts:11-20 (`as unknown as LedCommand` before checking fields), wifi-server/routes.ts:18-22, voice-assistant/live.ts:612-680. Voice-assistant also has hand-written byte scanners (find, numberValue) to avoid building trees. `request.json()` returns `Promise<JsonValue>` (sdk/http/index.ts:55, client-response.ts:28).

**Proposal.** `JSON.parse<T>(text)` / `decode<T>(bytes)` where T is a compile-time plain-data type; the compiler generates a streaming decoder:
- Every required field must be present with the declared JSON kind, otherwise a catchable Error naming the path. This closes the gap in the user's rule, which covered missing fields but not wrong-typed ones.
- `?:` fields may be absent.
- `null` is accepted only if declared.
- Undeclared fields are skipped without allocation.
- Integer kinds go through the checked conversion.
- Supported targets: arrays, tuples, nested objects, `Record<string, T>`, literal unions, and object unions discriminated by a literal tag field. Object unions without a tag are a compile error, as are classes, functions, Map and BigInt; Date must be declared as a string.
- `tryDecode<T>` returns `{ ok: true, value: T } | { ok: false, error: string }`.
- Existing size and depth limits are kept.

Untyped JSON.parse returns unknown.

**Impact.** Replaces about 25 lines of hand validation and the 2 cast sites in wifi-server, and the 4 JsonValue casts in voice-assistant. Adds `json<T>()` to the http request and response types. 4 tryParse uses (2 examples, 2 sdk).

### 21. Native binding results and native callback arguments (SDK descriptors) (measured)

**Today.** Arguments are checked against descriptors (index.mjs:1171-1186), but nothing compares the descriptor's result kind with the TS declaration. 20 bindings return 'value', an untyped OwnedData tree (runtime/src/native_data.rs:14-25) materialized as dynamic objects whose shape is only asserted by native.d.ts; examples include net info, fs stat/readdir, encoded info, resource info, SSR and 8 thread operations. One binding is any (httpInfo). Callback descriptors carry argument kinds (sdk/hardware/uart/bindings.mjs:49; widget event kinds in sdk/widgets/bindings.mjs), while the TS callback types are written separately.

**Proposal.** One schema per binding: the descriptor names its result type (scalar kind, handle kind, or plain-data interface) and its callback argument tuple. The builder generates or checks the TS declaration and generates the native typed record (Rust or C struct) from the same schema. Fixed AOT then needs no runtime shape check; debug and test builds can validate OwnedData against the schema. Split polymorphic results (httpInfo into server info and request info). Thread bindings become generic over handle T.

**Impact.** 20 'value' results and 6 'value' parameters in sdk bindings; 1 any result used at 2 sites. No example source changes.

### 22. External C library ABI results

**Today.** ABI1 and ABI2 results are checked against the declared kind at the boundary ('native library result violates its declared type or size', runtime/src/native.rs:222-256; ABI2 via exact::external). The TS declarations are generated by `bind` from the same manifest.

**Proposal.** This already satisfies the 'builder-predefined types' rule. Treat the generated declaration as authoritative. In fixed AOT, keep the one-compare check or make it a debug assertion.

**Impact.** No source changes.

### 23. Promise results, catch variables, thrown values, iterator results (measured)

**Today.** Catch variables are unknown under strict; `catch (e: any)` is still allowed (probe accepted). Rejection reasons are any. A user `Iterator<T>` gives `IteratorResult<T, any>` (probe accepted: `.value` used as number). Built-in iterators return undefined (examples/collections/main.ts:36). Any value can be thrown.

**Proposal.** No `any` in catch clauses. Rejection reasons and settled reasons become unknown in the SilicTS lib. Iterator and Generator default TReturn and TNext to undefined. Optionally restrict `throw` to Error values so catch variables are typed Error after one tag check.

**Impact.** 86 catch clauses (33 examples, 53 sdk), all unknown and unaffected. 5 reason sites become unknown; 2 already narrow with instanceof. 1 iterator.next() site.

### 24. Thread transfers and Frozen data (measured)

**Today.** SharedData&lt;T> and Frozen&lt;T> are mapped types (sdk/thread/types.ts:17-30). The runtime validates plain-data payloads, freezes them once, and rejects writes (runtime/src/frozen.rs). The SDK reads go through `as Frozen<T>` from unknown or Promise&lt;unknown> (sdk/thread/index.ts:19, 56, 109, 112, 131, 136). The variance hole (see the method-bivariance item) lets a `Signal<Dog>` carry an Animal.

**Proposal.** Typed `NativeThreadHandle<T>` plus generic native bindings returning `Frozen<T>`, so no casts. Invariance from the variance rule. Rejecting readonly-to-mutable turns Frozen writes into compile errors; the runtime write check remains as defense in depth.

**Impact.** 6 SDK casts removed. 0 example changes (captures are already restricted by callback-contracts.mjs).

### 25. delete, Object.assign, for-in, Function.call/apply (measured)

**Today.** delete lowers to VALUE.DELETE (library.mjs:229-232); TS rejects deleting required properties. Object.assign copies own enumerable properties through a helper (library.mjs:587); a probe typed the result as the class while methods were missing. for-in keys are typed string. call and apply are typed by strictBindCallApply and lowered to INVOKE_METHOD(_ARRAY).

**Proposal.** Allow delete only on dictionaries and Map, not on class or record-layout types. Object.assign only with plain-object sources (or reject it in favour of spread, which TS types correctly). for-in keys index only through the dictionary rule.

**Impact.** delete 0, Object.assign 0, for-in 1 (examples/collections/main.ts:44), Function.call 2 (examples/classes/decorators.ts:12 and 19, typed).

### 26. AOT consequences: what soundness can and cannot remove (measured)

**Today.** Each function compiles to a fast/strict pair behind a wrapper (aot/src/lib.rs:276-283); a failed guard resumes the strict copy (aot/src/scalar.rs:1367-1388, 1624). Measured in out/voice-assistant-device/application.ll (37 MB):
- 225 _fast and 225 _strict functions.
- Guards: 151 entry, 1,312 async-restore (register_initialized plus a re-check on resume), 303 property-reload, 26 buffer-reload, 3 primitive-reload.
- 329 uvm_aot_enter_strict calls and 2,801 property_generic paths.
- 4,534 uvm_aot_set_* flushes into boxed registers.
- Fast code still calls helpers: move 8,534, const 3,037, try_property_call 1,076, value_op 789, tick 17,404.

**Proposal.** Feed verifier-checked types to the AOT and emit one native function per source function with typed frames, including typed async state. What disappears: strict copies, entry/reload/restore guards, flushes kept only for deoptimization, and the u32 speculation. What remains is explicit: unwrap, bounds, conversion and call-depth traps (a trap, not a deoptimization), decode errors, union tag branches, and cancellation checkpoints. Dynamic property lookup also remains unless a separate rule set adds nominal classes and closed-world layouts with per-interface offset tables; structural typing is not removed by soundness.

**Impact.** Removes roughly 1.03 MB of strict code, by the background figure, plus the guard counts above. The net size and speed effect has not been measured, and the share of helper calls caused by unknown types versus cancellation ticks cannot be separated from IR counts alone.

## Open questions (as asked then; see the README for the user's decisions)

- Should a narrowing invalidated by an intervening call, await or getter be a compile error (Rust-like: bind it to a const) or an implicit unwrap trap at the use? 39 narrowed property-path reads currently rely on TS's unsound narrowing.
- Index writes: should `a[a.length] = v` be allowed as an append, or must every write satisfy i &lt; length? Should `arr[i] ?? d` on a non-optional element type become a compile error telling the user to write `arr.at(i) ?? d`?
- Should the variance rules (contravariant methods, invariant mutable members, readonly not assignable to mutable) be built as a post-TS pass over every assignability site, or by patching or forking TypeScript's relation checker? TS exposes no hook.
- Is shipping a SilicTS-specific standard library (noLib plus its own lib.d.ts with unknown instead of any) acceptable? Editors would then show SilicTS types rather than the stock ES2022 lib.
- Layout: should classes become nominal and sealed (no object literals typed as classes, no setPrototypeOf), with interfaces dispatched through closed-world offset tables? Soundness alone removes kind guards but not dynamic property lookup.
- Generics: monomorphize by representation class or keep uniform tagged boxes? Monomorphizing trades firmware flash for speed (memory note: performance first, flash last).
- Should ordinary `number` loop counters and indices get a static integrality analysis, or should integer kinds be required for performance-critical indexing? 144 index sites currently use plain number.
- JSON decode specifics: strip or reject undeclared fields (the user said strip), behaviour on duplicate keys, whether decoded values are mutable or Frozen, and how object unions without a literal tag field should decode.
- Which failures are fatal versus catchable? Recommended: unwrap, bounds, missing non-optional key and numeric conversion are fatal (consistent with AGENTS.md); JSON and native-schema decode failures are catchable. Confirm this, and whether `throw` should be restricted to Error values.
- Native 'value' results: is generating both the TS interface and the native struct from one schema acceptable, or should the runtime validate OwnedData against the schema in every build?
- Typed bytecode: does the package format gain per-function register type tables (a new UVM version) checked by the verifier? This is required before the AOT can trust types and drop its strict copies.
