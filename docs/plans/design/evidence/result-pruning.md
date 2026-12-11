<!-- SilicTS planning document. Project license not selected. -->

# Size study: whole-program pruning

> Provenance: rendered on 2026-12-11 from the session scratchpad file `size-questions/result-pruning.json` (size study of the voice-assistant firmware `out/voice-assistant-device`, 4,155,168 B, before phase 1). Text is unchanged; only the JSON structure became headings and lists. Each report was checked by an independent verifier; its confirmations, corrections and additions follow the findings and override them. `<scratch>/...` names a file in the temporary session folder; such files are evidence not preserved unless [README.md](../README.md) lists a copy.

Used by: stage P (−93.6 KB measured functions, about 72 KB estimated definition shrink).

## Summary

Today the toolchain only partly prunes. Function declarations are compiled lazily: a module or SDK function that nothing calls is never emitted. Imported modules are pulled in whole, though. Every top-level class and statement in an imported file is compiled, and every member of every class is always compiled (methods, getters/setters, constructor, plus generic definition and field-initializer code). The only exception is a hard-coded opt-in for the thread SDK classes. Class methods have no tree-shaking at all.

The AOT step compiles all 277 package functions and registers every one in a function-pointer table, so the ESP-IDF linker cannot drop any of them. Pruning therefore has to happen before AOT, and it belongs in the compiler, which has the TypeScript type checker. The firmware builder only sees a compiled .uvm with no types, and pruning there would make the firmware run different bytecode from the simulator.

Measured on the current voice-assistant build:
- A name-based pass (a member is kept if its name is ever used as a constant property key outside the class's own definition code) removes 28 class members plus one helper: 29 functions and 60,316 bytes of linked code. Shrinking the class-definition functions adds about 75 KB more (estimate), so roughly 135 KB.
- A type-aware pass that also drops classes that are never instantiated (rapid type analysis, RTA) removes 33 functions and 93,631 bytes measured. With about 72 KB of estimated definition shrink, that is roughly 166 KB.

The biggest single item is 22 never-called Canvas2D Context methods: 46,396 bytes, plus 3,603 for a helper only Context.save uses. They are dead because the compiler turns direct ctx.beginPath()/moveTo() calls into native canvas commands and never calls the class methods. Next come the TLS Server class, which is never constructed (32,335 bytes measured for the whole class), audio Device.close (5,264, type-aware only) and setVolume (3,625), JSON Parser.digit (1,468), and the TLS/UDP Socket.info and Server.info methods (470 each).

A purely name-based pass with no type information would remove nothing. The build has 8 property reads/writes with a non-constant key (all on arrays, Buffers or records), and without types any of them could in principle reach a class instance.

Two adjacent flash costs are larger than the pruning itself:
- **Class code:** the 8 classes cost 737,842 bytes (37% of the 1,974,556 bytes of compiled app code). Of that, 419,801 bytes is class-definition and constructor scaffolding that supports decorators even when a class has none. Roughly 11.7 KB per class plus 2.67 KB per member (estimated by fitting the 8 classes).
- **Duplicate fast/strict copies:** 172 functions get both a fast and a strict copy. The strict copies total 949,491 bytes. Firmware never uses an instruction budget, but the strict copy is still where the fast code falls back when a type guard fails, so it cannot simply be omitted. Dropping the fast copy only for code that runs once (startup and class definitions) saves 149,649 bytes measured.

For safety I never read config.ts. The type analysis substituted config.example.ts, and the bytecode decoder only tested constant strings for membership and never printed them.

## Findings

### 1. (measured)

Module/SDK function declarations are already compiled lazily: a function body is emitted only when compiled code calls it or uses it as a value (callableQueue). Unused exported/imported function declarations never reach the package (e.g. sdk/tls listen() and setTime() are absent from this build's 277 functions).

**Evidence.** compiler/index.mjs:818-830 userCall -> compiler/async.mjs:140-191 function() pushes to compiler.callableQueue; queue drained at compiler/index.mjs:755-797; compiler/async.mjs:62 'Declaring an unused helper does not materialize its environment'. Decoded application.uvm function list (scratch decode.mjs/probe.mjs) contains no listen/setTime.

### 2. (measured)

Imports are whole-module: an import visits every top-level statement of the target file, and startup compiles every class declaration and non-function top-level statement of every visited file. Class members are compiled unconditionally (every method/getter/setter becomes a CLOSURE in the class definition function, plus constructor). The only member/class pruning is opt-in for SDK PURE_CLASSES, which today are only the thread SDK classes (static members only for Thread).

**Evidence.** compiler/modules.mjs:99-141 import() -> this.visit(source) (line 140), reexport line 153; compiler/index.mjs:714-724 loop over graph.files statements, classes.declaration at 717; compiler/classes.mjs:278-290 declaration, 292-387 definition, member callable at 356, constructorCallable 409; existing pruning compiler/modules.mjs:182-235 (unusedPureClassMembers/unusedPureClasses), used at compiler/index.mjs:697-717 and compiler/classes.mjs:47,57; PURE_CLASSES only in sdk/thread/bindings.mjs:9-10. SDK works around it manually: sdk/canvas/index.ts:75 'Lazy classes keep an unused import free...' and sdk/audio/index.ts:18 wrap classes in factory functions.

### 3. (measured, 1,974,556 B)

LLVM AOT compiles every package function and the generated registration vector references all of them, so ESP-IDF --gc-sections cannot remove dead application functions; pruning must happen before AOT emission.

**Evidence.** aot/src/lib.rs:276-285 iterates program.functions with no reachability filter; aot/src/lib.rs:603 and 636-638 emit extern decls and `let functions: Vec<NativeFunction> = vec![uvm_aot_fn_N,...]`; out/voice-assistant-device/application.rs:1199 lists all 277 (grep count 277); application.rs:1197 include_bytes! the full application.uvm.

### 4. (measured, 949,491 B)

Fast/strict duplication: 172 of 277 functions get a wrapper + _fast + _strict pair (strict total 949,491 B, fast 906,383 B, single/wrappers 118,682 B; total AOT function code 1,974,556 B). Firmware always runs with budget 0, so entry always takes _fast, but _strict is also the deoptimization continuation for failed scalar guards, property reload after effects and call-depth limits, so it cannot simply be dropped. A strict-only mode already exists program-wide (size-limit fallback) and could be applied per function.

**Evidence.** aot/src/lib.rs:277-285 (wrapper + _strict when scalar::Analysis::with_kernels is Some); aot/src/lib.rs:147-157 optimize=false retry emits a single variant; runtime/src/execution.rs:56-58 fast_enabled = budget==0; runtime/src/aot.rs:604-606; runtime/src/lib.rs:96 DEFAULT_BUDGET=0; platforms/esp32s3/src/lib.rs:1538-1540 passes DEFAULT_BUDGET; deopt calls into _strict at aot/src/scalar.rs:1377-1387, 1504-1513, 1624. Sizes: scratchpad fnsizes.tsv (from linked sections of uvm_aot_fn_N*), awk sums.

### 5. (measured, 149,649 B)

Run-once functions (startup and the 8 class-definition functions) carry full _fast copies that execute once at mount; making them strict-only would save their fast copies.

**Evidence.** fnsizes.tsv fast column: startup 12,626 + Object_definition_{4,5,6,7,88,89,90,96} fast 25,096+8,876+7,923+8,876+55,957+6,947+8,122+15,226 = 149,649 B (scratch extra.mjs). Object_definition_88 is specialized only because of the runInitializers loop counter (compiler/classes.mjs:193-201).

### 6. (measured)

How functions are referenced in bytecode: direct-by-id calls are CALL(33), ASYNC_CALL(41) and GENERATOR_CALL(61). Function values are created only by CLOSURE(36); this covers class methods, accessors, constructors, arrows, nested function values and decorator helpers. Values are invoked indirectly by INVOKE(40), INVOKE_ARRAY(56), INVOKE_METHOD(57), INVOKE_METHOD_ARRAY(58), PROMISE_OP(59) reactions, SET_TIMER(46) for timers and animation frames, and NATIVE_CALL(35) callable parameters (thread spawn). There is no call-by-name opcode: obj.m() is CALL __get_property(obj, CONST 'm') followed by INVOKE_METHOD. Getters and setters fire inside __get_property/__set_property through a VALUE GETTER/SETTER lookup. Package tables also reference functions by id: startup, text bindings, events, property and style bindings, data and static callbacks, GPIO onChange, UART onReadable, and the callables table. In this build, 1,667 key-taking get/set/has/delete sites were decoded; 8 have non-constant keys outside class plumbing.

**Evidence.** compiler/bytecode.mjs:4-16 opcodes, 62-68 function encoding, 83-86/158-176 tables; compiler/library.mjs:9-14 VALUE sub-ops, 91-114 accessHelper/get/set (GETTER/SETTER then INVOKE_METHOD), 377 invoke; compiler/index.mjs:184,220,245,525,604,984 table pushes, 1414-1419 callValues layout; runtime/src/execution.rs:965-1035 dispatch; runtime/src/async_execution.rs:633 (CLOSURE), 681 (INVOKE), 701 (ASYNC_CALL), 784 (SET_TIMER), 834 (PROMISE_OP); sdk/thread/bindings.mjs:16 spawn takes 'callable'. Implicit name uses emitted by the compiler: iterators.mjs:58,122 ('next','return'), generators.mjs:29-35 ('throw','return'), equality.mjs:108 ('toString','valueOf'), async.mjs:280 ('then'), widgets.mjs:34 (__attach). Scratch names.mjs: 'key sites checked 1667 ... dynamic-key sites 8'.

### 7. (measured, 737,842 B)

The voice-assistant package has 277 functions; 100 of them (8 class-definition functions plus 92 member closures including constructors) belong to 8 classes and total 737,842 B (37% of AOT function code). Per class: Canvas Context 262,612; JSON Parser 180,308; audio Device 94,523; UDP Socket 56,306; TLS Socket 50,587; Canvas Element 32,936; TLS Server 32,335; Canvas Ref 28,235. Definitions plus constructors alone are 419,801 B.

**Evidence.** Scratch size-questions/names.mjs (members.json) + fnsizes.tsv; awk over constructor/definition rows; class mapping from closures created in Object_definition_N (graph.json closure edges).

### 8. (estimate, 135,000 B)

Name-based pruning, using constant keys of get/set/has/delete taken from the bytecode (definition plumbing excluded), removes 28 members plus 1 helper: 29 functions and 60,316 B of measured linked code, plus 6,792 B of bytecode. Estimated definition-function shrink: 28 x ~2.67 KB ≈ 75 KB. Total ≈ 135 KB of flash. A 'string constant appears anywhere' variant gives the identical result.

**Evidence.** Scratch size-questions/names.mjs output: 'pruned members 28, unreachable functions 29, measured linked bytes 60316, bytecode bytes 6792'. Members: 22 Canvas Context methods, Server.accept/info, tls Socket.info, udp Socket.info, Device.setVolume, Parser.digit, plus __spread_object (only referenced by Context_save_157). Per-member definition cost from a least-squares fit over the 8 definitions: fixed 11,722 B + 2,665 B per member (estimate).

### 9. (estimate, 166,000 B)

A type-aware call graph with RTA (track class types, drop never-instantiated classes) removes 33 functions and 93,631 B measured, plus 9,928 B of bytecode. It adds TLS Server's whole definition (18,170) and constructor (7,794), Server.close (2,087) and Device.close (5,264). With ≈72 KB of estimated definition shrink for 27 members in kept classes, the total is ≈166 KB of flash.

**Evidence.** Scratch size-questions/types.mjs (TypeScript checker; config.ts redirected to config.example.ts; site liveness from application.uvm.map.json lines) reports Server instantiated=false (only `new Server` is in uncompiled listen(), sdk/tls/index.ts:47-48) and Device unused setVolume, close. extra.mjs: 'removed functions 33, measured linked bytes 93631, bytecode bytes 9928'.

### 10. (measured, 49,999 B)

The 22 Canvas2D Context methods are dead because the compiler lowers ctx.beginPath()/moveTo()/lineTo()/stroke()/clearRect()/... on CanvasRenderingContext2D straight to the native `command` binding, so the class methods of the same names are never called. Their bodies total 46,396 B, plus __spread_object 3,603 B used only by Context.save. Largest: roundRect 9,594; ellipse 3,559; restore 3,332; clip 2,801; save 2,265; reset 2,250.

**Evidence.** sdk/canvas/bindings.mjs:6-26 (operations/directMethods with receiverProperty 'handle'); compiler/index.mjs:1296-1307 emits GET 'handle' + NATIVE_CALL; drawEyes disassembly pc 6-33 shows VALUE_OP GET 'handle' then NATIVE_CALL with 12 args; face.ts calls beginPath x6, moveTo x8, lineTo x4, clearRect x2, stroke x1; scratch sums.mjs.

### 11. (measured, 40,832 B)

Other removable items, measured: TLS Server class 32,335 total (definition 18,170 + constructor 7,794 + accept 3,814 + close 2,087 + info 470); Device.close 5,264 (type-aware only, since the name 'close' is used by sockets); Device.setVolume 3,625; Parser.digit 1,468; tls Socket.info 470; udp Socket.info 470. Two websocket closures in the object literal returned by open() sit under keys that are never read: ping (callback_218) 2,228 B and terminate (callback_223) 237 B. Removing those needs escape analysis, because object-literal functions are enumerable own properties.

**Evidence.** fnsizes.tsv rows 6, 42-45, 183, 181, 25, 40, 49; scratch extra.mjs 'never-read key "ping" closure callback_218 2228 stored in open', 'terminate ... 237'.

### 12. (measured)

Pure name-based pruning without receiver types is defeated by dynamic keys. The 8 compiled sites with non-constant keys all have array, Buffer or record receivers (live.ts:305/306/310/313 call.busy[slot] and call.frames[slot]; sdk/json/index.ts:161 result[key]; sdk/websocket/client.ts:169 headers[names[index]]; client.ts:315 FRAME_ERRORS[-info]; plus __spread_object), but bytecode alone cannot prove that. A sound bytecode-only pass would therefore keep every member here: 0 bytes removed.

**Evidence.** Scratch names.mjs dynamic-key list; types.mjs receiver types (boolean[], Buffer[], { [key: string]: JsonValue }, Headers, string[]), each reaching no class.

### 13. (measured, 191,224 B)

The firmware builder takes an already compiled .uvm (no TypeScript types), and the firmware embeds that package. Its instruction bytes are 191,224 B (23,903 instructions x 8 B) of the 216,350 B package. Pruning in the compiler also shrinks this embedded copy, by about 13-17 KB at the estimated rate, and the simulator package.

**Evidence.** tools/firmware.mjs:200-212 (input must be .uvm, written to application.uvm); application.rs:1197 include_bytes!; scratch decode.mjs/probe.mjs: 'instructions 23903 instruction bytes 191224'; bytecode estimate = removed function bytecode (6,792 or 9,928) + ~240 B/member of definition code.

### 14. (estimate)

Recommended location: whole-program pruning should run in the compiler before encodePackage, as a fixpoint over reachable code. Generalize SourceGraph.unusedPureClasses/unusedPureClassMembers and the record.members filter, and compile class members lazily like callableQueue. The compiler has the TypeScript types, knows which keys it generated itself (environment plumbing versus user code), and knows its own intrinsic lowerings. Doing it there shrinks the bytecode, the simulator package and the AOT output together. Because the package format does not change, simulator/firmware parity and the fixed AOT identity checks are preserved. Keep the separate AOT-side work in AOT: a strict-only policy for run-once functions and a lean class lowering when a class has no decorators.

**Evidence.** compiler/index.mjs:690-717 (graph construction and existing pruning hooks), compiler/classes.mjs:47,57 (member filter), compiler/index.mjs:797-799 (allocateRegisters then encodePackage). AGENTS.md: 'Keep compiler, portable runtime, renderer, and platform host responsibilities separate'; fixed AOT validates the exact package snapshot.

### 15. (estimate)

Main correctness risks a pruning pass must handle:
(1) Type assertions and casts. The canvas SDK does `new Context(...) as unknown as CanvasRenderingContext2D`, and a naive type pass wrongly marked Context.fill dead until `implements`/cast flows were added.
(2) any/unknown/generics/object receivers: fall back to name-based.
(3) Dynamic obj[k] on possible class instances: keep all members of every class that can reach it.
(4) Name uses emitted by the compiler itself: next/return/throw, toString/valueOf (ToPrimitive), then, __attach/__mounted, Symbol.iterator. Intrinsic native lowerings work the other way, bypassing methods.
(5) Getters/setters fired by plain reads/writes, destructuring, `in` (HAS), delete and optional calls (?.).
(6) Decorators: context.access closures capture member keys, addInitializer exists and methods can be replaced, so keep all members of decorated classes.
(7) Class-definition side effects (static blocks, static initializers, extends expressions): drop a whole class only when its definition is effect-free (the existing PURE_CLASSES rationale).
(8) Overrides and super calls in class hierarchies.
(9) Object-literal methods are enumerable (Object.keys, spread, assign), unlike class methods, which are defined non-enumerable.
(10) Function ids change: the source map, callables table, kernels, tests and verify-firmware expectations must be regenerated from the pruned package.

**Evidence.** sdk/canvas/index.ts:208; compiler/classes.mjs:206-235 (decorator access/get/set helpers with captured keys), 193-201 runInitializers, 357-ish define(...,false) for methods; compiler/modules.mjs:208-209 comment on ordinary classes retaining module initialization; compiler/library.mjs:91-108 accessor dispatch.

### 16. (measured, 419,801 B)

Adjacent, larger flash cost: the generic class lowering stores keys and initializer queues in an environment object and runs two initializer loops per field even when a class has no decorators. Trivial constructors are therefore large: TLS Server constructor (1 field + 1 parameter property) is 7,794 B and Device constructor is 27,356 B. A decorator-free fast path is outside pruning but is the biggest lever on class cost; savings are unmeasured.

**Evidence.** compiler/classes.mjs:330-345 per-member environment key/extras get/set, 389-407 fields() with runInitializers (193-201); fnsizes.tsv constructor rows (Parser 18,111; Context 15,523; Element 11,604; Socket 7,789/7,670; Ref 6,283); definitions+constructors 419,801 B.

## Open questions

- Definition-function shrink per removed member (≈2.67 KB, from a fit over the 8 class definitions) is an estimate; only a rebuild with members actually pruned would measure it.
- Type-aware liveness used source-map line granularity to decide whether a call site is compiled; a site sharing a line with compiled code could be misclassified.
- RAM effect (prototype entries, closure objects and environment-object keys per removed member) was not measured; it needs a heap snapshot on the board or in the desktop runtime.
- How much of the 949,491 B of _strict code is ever executed on the board (as a deopt target) is unknown without runtime counters; replacing whole-function strict copies with per-region fallbacks needs a design and benchmark.
- Object-literal function properties (websocket ping/terminate, 2,465 B) need an enumeration/escape analysis decision before they can be pruned safely.
- Whether to make pruning default for desktop/simulator builds as well (recommended for parity) or only for board targets is a product decision.

## Verification

### Confirmed

- Function declarations compile lazily through callableQueue (compiler/index.mjs:755-797; compiler/async.mjs:140; userCall at index.mjs:818-830). tls listen() and setTime() (sdk/tls/index.ts:9 and :47) are absent from the 277 package functions.
- Imports pull in whole modules (compiler/modules.mjs:140 and :153). Startup compiles every class declaration and non-function top-level statement of every visited file (index.mjs:714-724). Class members are filtered only by compiler.unusedClassMembers (classes.mjs:47 and :57). PURE_CLASSES exists only for the thread SDK (sdk/thread/bindings.mjs:9-10).
- AOT emits all 277 functions and lists every one in the registration vec, so --gc-sections cannot drop any of them (aot/src/lib.rs:276-285 and 636-638; application.rs:1199). application.rs:1197 embeds the full 216,350 B package with include_bytes!. The package has 23,903 instructions = 191,224 B (re-run).
- fnsizes.tsv (Dec 10 22:18) is older than the build (Dec 11 00:37), but I re-derived per-function .text+.literal+.rodata from the current build/uvm_firmware.map and got 0 differences. AOT code is 1,974,556 B, which is all of application.o's linked bytes: fast 906,383, strict-section 949,491, single-column 118,682.
- fast_enabled() is budget==0 (runtime/src/execution.rs:56-58). DEFAULT_BUDGET=0 (runtime/src/lib.rs:96), and the ESP32-S3 host passes it (platforms/esp32s3/src/lib.rs:1540). Fast code falls back to _strict on guard, call-depth and reload failures (aot/src/scalar.rs:1387, 1513 and 1624).
- Per-class linked bytes, recomputed from the map: Context 262,612; Parser 180,308; Device 94,523; udp Socket 56,306; tls Socket 50,587; Element 32,936; Server 32,335; Ref 28,235. Total 737,842 B. Definitions + constructors 419,801 B. TLS Server breakdown 18,170 + 7,794 + 3,814 + 2,087 + 470.
- The non-fixpoint name-based result (28 members, 29 functions, 60,316 B, 6,792 B bytecode) and the type-aware RTA result (33 functions, 93,631 B) reproduce exactly.
- The build has exactly 8 reachable get/set sites with a non-constant key, at the listed locations. Device.setVolume 3,625, Parser.digit 1,468 and Socket/Server.info 470 each are correct.
- Run-once fast copies total 149,649 B. Startup has no loops or awaits, and the 8 definition functions have no awaits.
- The firmware builder accepts only a .uvm file (tools/firmware.mjs:200). The bytecode has no call-by-name opcode, and getters/setters run inside __get_property/__set_property (compiler/library.mjs:91-114). No runtime Rust code looks up toJSON/toString/then by name: every implicit name use is a constant key the compiler emits.
- Class methods are defined non-enumerable (classes.mjs define(..., false)), while object-literal closures are enumerable own properties. The recommendation to prune in the compiler before encodePackage is sound.

### Corrections (these override the findings)

1. **Claim:** 172 of 277 functions get a wrapper + _fast + _strict pair; strict copies total 949,491 B.
   **Correction:** 225 of 277 functions get both variants: application.ll has 225 _fast and 225 _strict definitions. In 53 of them, LLVM inlined the strict body into the uvm_aot_fn_N wrapper, so those bytes are counted in the single column, not the strict column. Only 52 functions have a single variant (30,863 B). Measured strict-section bytes are 949,491, plus about 78.8 KB of inlined strict bodies (80,935 B for those 53 wrappers, minus about 40 B per wrapper stub, estimated), so strict code is about 1.03 MB.
   **Evidence:** grep -c on application.ll gives 225 _fast and 225 _strict defines. In the current map, 53 functions have a _fast section but no _strict section. For example, uvm_aot_fn_2 (createPose) is a 1,366 B wrapper that references uvm_aot_resume_pc and uvm_aot_tick, which is strict code. Scratch script rv/mapfns.mjs and rv/deopt.mjs.

2. **Claim:** _strict cannot simply be omitted because it is the deoptimization continuation.
   **Correction:** That is true for only 167 of the 225 functions. For the other 58, the optimized _fast code has no reference to its own strict code. Their strict code is reachable only through the wrapper's runtime uvm_aot_fast_enabled() branch, which always returns 1 in firmware because the budget is always 0. That code is dead in fixed-AOT firmware:
- 5 separate strict sections, 48,829 B measured: startup 16,314; createCall 11,021; textValue 8,391; parseColor 6,642; hexColor 6,461.
- 53 strict bodies inlined into wrappers, about 78.8 KB (estimated from 80,935 B).
Making fast_enabled a build-time constant for fixed firmware would let LLVM drop about 127.6 KB with no pruning. Strict-only definitions (137,023 B of definition fast copies) stack on top of that.
   **Evidence:** rv/deopt2.mjs over objdump -r of application.o checked .text and .literal relocations of each uvm_aot_fn_N_fast for its own .text.uvm_aot_fn_N_strict, uvm_aot_fn_N_strict or uvm_aot_fn_N: 167 have such a reference and 58 do not. The 5 separate strict sections are referenced only from .literal.uvm_aot_fn_N (the wrapper) and their own rodata. Wrapper source: aot/src/lib.rs:281; runtime hook: runtime/src/aot.rs:604-606.

3. **Claim:** The name-based pass removes 28 members plus 1 helper: 29 functions, 60,316 B linked, 6,792 B bytecode.
   **Correction:** names.mjs is not a fixpoint. It collects used keys from every compiled function, including the ones it then removes. The dead Context.roundRect is the only user of the keys moveTo, closePath, roundFirstHalf and roundSecondHalf, and those dead helpers are the only users of arc and lineTo. A least-fixpoint pass from the roots removes 34 members: 35 functions, 89,998 B linked, 10,312 B bytecode. The additional removals are roundFirstHalf 11,740; roundSecondHalf 11,184; arc 3,235; moveTo 1,305; lineTo 1,301; closePath 917 (29,682 B). Splitting getters from setters (keep a getter only if the key is read, a setter only if it is written) also drops the 7 never-read Context getters (3,861 B): 42 functions, 93,859 B, 11,040 B bytecode.
   **Evidence:** rv/fix.mjs and rv/lfp.mjs, using the same decoder and roots as names.mjs. The non-fixpoint mode reproduces 28/29/60,316/6,792 exactly. Call sites: sdk/canvas/index.ts:171-185 (this.moveTo/roundFirstHalf/roundSecondHalf/closePath/arc/lineTo inside roundRect and its helpers). voice-assistant sources (config.ts not read) never call .arc( or .closePath(. Their moveTo/lineTo calls are natively projected, so they emit no 'moveTo' key.

4. **Claim:** Type-aware call graph with RTA removes 33 functions / 93,631 B (≈166 KB with definition shrink).
   **Correction:** This is understated for the same fixpoint reason, and it also ignores the getter/setter split. RTA plus fixpoint gives 39 functions, 123,313 B linked, 13,448 B bytecode. Adding the split removes the 7 Context getters plus the globalAlpha (1,958), lineJoin (5,427) and miterLimit (1,942) setters. The app never writes those three; name-based analysis keeps them only because their own body (this.values.lineJoin = value) and defaults() use the same key on a plain object. That gives 49 functions, 136,501 B linked and 15,224 B bytecode, measured. There are 43 removed members in kept classes; at the agent's fitted ~2.67 KB per member, definitions shrink by about 115 KB (estimate). Total is about 250 KB, not 166 KB.
   **Evidence:** rv/fix.mjs, which appends the blocked sets. grep over the voice-assistant sources (excluding config.ts) finds no globalAlpha, lineJoin or miterLimit. Getters are the 551-555 B closures Context_*_121..133 in fnsizes.tsv. Context definition fn 88 is 128,838 B for 44 members.

5. **Claim:** The 22 Context methods are dead because the compiler lowers ctx.beginPath()/moveTo()/... straight to the native command binding.
   **Correction:** That explains only 14 of the 22 (21,142 B): beginPath, quadraticCurveTo, bezierCurveTo, rect, stroke, fillRect, strokeRect, clearRect, setTransform, transform, resetTransform, translate, rotate and scale. Those are dead in every app that calls them through CanvasRenderingContext2D. The other 8, including the largest, are dead only because this app never calls them, 25,254 B in total: roundRect 9,594; ellipse 3,559; restore 3,332; clip 2,801; save 2,265; reset 2,250; strokeLines 981; isContextLost 472. In all, 17 operations are projected (sdk/canvas/bindings.mjs:6-12); moveTo, lineTo and closePath are also projected, which is why they become dead under the fixpoint.
   **Evidence:** sdk/canvas/bindings.mjs:6-12 operations list; compiler/index.mjs:1296-1307; awk over fnsizes.tsv.

6. **Claim:** websocket ping (callback_218) 2,228 B and terminate (callback_223) 237 B are removable (2,465 B).
   **Correction:** Removing those two closures also removes the module function ping() (sdk/websocket/client.ts:252, 4,096 B), whose only caller is the ping closure. The total is 6,561 B.
   **Evidence:** rv/ws.mjs: blocking callback_218 and callback_223 makes callback_223(237), callback_218(2228) and ping(4096) unreachable.

7. **Claim:** A purely name-based pass with no type information would remove nothing (sound bytecode-only pass: 0 bytes).
   **Correction:** That holds only if every non-constant key is treated as a wildcard. Simple local provenance at bytecode level clears 4 of the 8 sites:
- sdk/json/index.ts:161 and sdk/websocket/client.ts:169 have receivers created by VALUE.OBJECT in the same function, so they are plain objects and cannot hit a class member.
- client.ts:315 uses a key produced by NEG, which is numeric and matches no member name.
- __spread_object becomes dead once Context.save is removed.
Only the 4 live.ts:305/306/310/313 sites need more work: their key comes from a captured let slot cell (CELL_GET) and would need cell value-kind inference. Compiler-side types remain the easier route, but bytecode-only analysis is not stuck at zero.
   **Evidence:** rv/dyn.mjs key/receiver provenance. json:161 SET key from INVOKE_METHOD, receiver VALUE_OP at pc 4. client.ts:169 receiver VALUE_OP 0 (OBJECT) at pc 35. client.ts:315 key from op 13 (NEG). live.ts sites: key from op 38 (CELL_GET). __spread_object: param receiver.

8. **Claim:** Module/SDK function declarations are already compiled lazily, so unused functions never reach the package.
   **Correction:** Laziness is relative to compiled code, not to live code. Class members and object-literal closures are compiled eagerly, so helpers used only by dead members are still compiled, and there is no cascade. Examples: __spread_object 3,603 B (only caller Context.save), websocket ping() 4,096 B (only caller the dead ping closure), and roundFirstHalf/roundSecondHalf (only caller roundRect). Top-level const arrow functions and object-literal closures in visited modules are also compiled eagerly through startup (index.mjs:719 declaration). This build has none, but a design must cover them.
   **Evidence:** rv/lfp.mjs and rv/ws.mjs cascades; compiler/index.mjs:714-724; compiler/async.mjs:62-63 (only FunctionDeclaration is skipped).

### Missed by the report

- Fixed-AOT firmware could constant-fold uvm_aot_fast_enabled to 1, since the budget is always DEFAULT_BUDGET=0. That makes about 127.6 KB of strict code unreachable and lets LLVM drop it (48,829 B measured plus about 78.8 KB estimated inlined into wrappers). It changes no package format and no simulator behavior, because the simulator interprets .uvm. Combined with strict-only definition functions (137,023 B of fast copies, measured), about 265 KB of fast/strict duplication can go without any pruning. Desktop AOT and any explicit-budget path must keep the runtime check.
- Pruning must be a least (optimistic) fixpoint worklist seeded from roots, with getters and setters tracked separately. A pessimistic pass that starts from everything kept leaves self-sustaining members, such as a setter whose body writes the same key on another object. The right shape is to mark a member live only when its key is read or written from already-live code, then iterate.
- The compiler already has the hook to realize the definition-function shrink: compiler.unusedClassMembers filters record.members before definition codegen (classes.mjs:47 and :57). A two-pass compile can reuse it directly: compile, compute the live member set from types plus emitted constant keys (which include the compiler's own next/return/throw/then/toString/__attach keys), then recompile with the set. It must be combined with filtering classes that are never instantiated (generalize unusedPureClasses), not with the current SDK opt-in only.
- The scratch analyses use in-degree-0 functions as roots, which here are only startup (0) and text_3 (11). A real pass must seed roots from every package table: text, property and style bindings, events, static callbacks, GPIO onChange, UART onReadable, callables and native callable parameters. Otherwise a table-referenced function whose only bytecode in-edge comes from a removed function would be dropped wrongly.
- Removing a member saves more than its _fast/_strict function. The definition loses its key/env slots and DEFINE/ACCESSOR code, and application.rs loses the per-function FIXED_EXECUTION metadata, scalar/property kernel entries and extern declarations. Bytecode savings with the corrected sets are 10.3-15.2 KB of member functions plus about 240 B per member of definition code (estimate), so about 18-25 KB of the 191 KB embedded instruction bytes, not 13-17 KB.
- Corrected bottom line for this build, measured linked bytes before definition shrink:
- name-based fixpoint: 89,998 B
- name-based with getter/setter split: 93,859 B
- type-aware + RTA + fixpoint + split: 136,501 B
- websocket object-literal closures: +6,561 B with escape analysis
- fast_enabled constant-fold: about 127.6 KB, independent of the above
- strict-only class definitions: 137,023 B, independent of the above
