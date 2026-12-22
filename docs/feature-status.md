# SilicTS feature implementation tracker

Last reviewed: **2026-12-05**.

This is the living checklist for implemented and missing TypeScript/JavaScript features in SilicTS. It describes the current compiler and runtime, not a promise of full TypeScript, ECMAScript, Node.js, or React compatibility. The interpreter and LLVM AOT use the same supported language frontend; native compilation does not enable additional syntax.

| Status | Meaning |
| --- | --- |
| Implemented | Works within the scope described in the row and linked guide. |
| Partial | A useful subset works, with missing forms or differences from normal JavaScript. |
| Not implemented | No supported implementation. Notes distinguish missing work from intentional restrictions. |
| Planned / deferred | Work recorded for a future phase; no implementation or compatibility change is included yet. |

Type checking and editor completion are not proof of runtime support. SilicTS first uses TypeScript's checker, then validates and lowers its supported subset. A declaration can appear in autocomplete and still fail the SilicTS build. Missing rows are not an implementation schedule, and an unlisted API should not be assumed to work.

## TypeScript types and declarations

Evidence: [module analysis](../compiler/modules.mjs), [compiler checks and lowering](../compiler/index.mjs), and [module guide](modules-guide.md).

| Feature | Status | Current scope or missing work |
| --- | --- | --- |
| Type annotations, interfaces, type aliases, unions | Implemented | Ordinary type information is checked and erased; supported native numeric types also determine checked numeric representation. Runtime values must still be supported. |
| Compact object layouts and native field calls | Partial | Eligible plain scalar records use shared layouts and unboxed numeric/boolean fields at fixed offsets. ABI8 keeps guarded field/index results native and specializes bounded pure numeric call chains; dynamic kinds/shapes safely fall back without changing identity or replaying effects. Mixed managed records and arbitrary native C struct bindings remain pending. See [object layouts and measurements](object-layout-guide.md). |
| Fixed scalar records and typed JSON parsing | Partial | Closed allocations use shared layouts and native scalar slots. [Typed parsing](collections-guide.md#typed-json-input) validates supported data schemas. Broader reference layouts and polymorphic dispatch remain open. |
| Generic type aliases, conditional/mapped types, type queries | Implemented | Type-only use is checked and erased; resulting runtime operations must be supported. |
| Named type-only imports and exports | Implemented | Erased after type checking. |
| `let` and `const` declarations | Implemented | Lexical scope, shared captures, and supported imported module initialization. |
| Object/array destructuring | Partial | Nested binding and assignment patterns, defaults, object/array rest, computed keys and ordered single evaluation. Array patterns support custom synchronous iterables with iterator cleanup; object rest copies enumerable string and supported Symbol keys. See [iterators](iterators-and-generators.md) and [compatibility tests](../tests/language-compatibility.test.mjs). |
| `var` declarations | Not implemented | Use lexical `let`/`const`. |
| Type assertions, `satisfies`, non-null assertions | Partial | S1a rejects unsafe representation-changing casts; safe upcasts and proved class narrowing remain supported. Assertions do not validate JSON or create native capabilities. Explicit typed unwrap/panic operations belong to S1b. See [source types](sound-types.md). |
| `enum`, `const enum` | Implemented | Numeric/string/mixed enums, numeric reverse mappings, computed initializers, merged declarations, local enums and source imports/reexports. Const enum members inline and erase. Ambient runtime enum values require an executable implementation. |
| Runtime `namespace` | Not implemented | Runtime namespace declarations and enum/namespace merging remain unsupported. |
| User-defined classes and custom instances | Implemented | Constructors, fields, parameter properties, methods, inheritance/overrides, `super`, static members/blocks, getters/setters, and branded private members; see [class guide](classes-guide.md). Built-in subclassing is separate unfinished work. |
| Modern decorators and auto-accessors | Partial | Class/member decorators, replacements, initializers, and public/private accessors. No legacy decorators, parameter decorators, Symbol metadata, or emitted type metadata. See [Node comparisons](../tests/class-libraries.test.mjs). |
| `any` / `unknown` source values | Intentionally rejected | S1a rejects explicit, inferred and nested top types in applications and SDK contracts. Use concrete types, resolved generic call contracts or explicit closed unions. JSON uses JsonValue; recoverable errors require string name/message. See [source types](sound-types.md). |

## Functions and control flow

Evidence: [module guide](modules-guide.md), [async guide](async-guide.md), [loop tests](../tests/loops.test.mjs), and [function/module tests](../tests/modules.test.mjs).

| Feature | Status | Current scope or missing work |
| --- | --- | --- |
| Named functions, calls, returns, recursion | Implemented | Supported argument/result types; bounded call depth and register storage. |
| Arrow functions, function expressions, lexical closures | Implemented | Supported UVM10 contexts; captured variables use shared cells. Static UI/UART roots retain their documented startup-capture restrictions. |
| Nested named function declarations | Implemented | Lexical-block hoisting, stable identity per activation, mutual recursion, shared captures, per-iteration environments and async declarations. Captured lexical reads retain TDZ checks. |
| Generic functions and overload declarations | Implemented | Type parameters erase; reachable implementations compile once with supported runtime operations. |
| Default, optional, rest, or destructured parameters | Partial | Supported binding patterns, defaults, array rest and object rest, including custom synchronous iterable array patterns. Async iterators require `for await...of`; destructuring is synchronous. See [source-library tests](../tests/library.test.mjs). |
| `if` / `else`, conditional expressions (`condition ? a : b`) | Implemented | JavaScript truthiness, including objects and empty/non-empty strings. |
| Classic `for` and `while` | Implemented | Labelled/unlabelled `break`/`continue`, lexical loop variables, and applicable `finally` cleanup. There is no default instruction cap; explicit budgets remain available. |
| `switch` | Implemented | Strict matching, case-expression order, fallthrough, default, break, outer-loop continue, and finally unwinding; interpreter and LLVM AOT. |
| `do...while` | Implemented | Body runs before its condition; break/continue, awaited bodies/conditions, finally cleanup and explicit instruction budgets retain their existing semantics. |
| `for...of`, `for...in`, built-in iterators | Partial | Arrays, strings by Unicode code point, numeric typed arrays, PackedArray, Buffer, Map/Set and their iterators; prototype-aware enumerable string keys for `for...in`. Fresh per-iteration lexical bindings and `await` inside the body. `for await...of` awaits values from these synchronous built-ins inside async functions/application entry. Custom sync/async protocols and synchronous generators are supported; iterator helper methods remain pending. See [iterators and generators](iterators-and-generators.md). |
| Labels and labelled `break`/`continue` | Implemented | Labels on statements/blocks and chained loop labels; continue targets must be loops. Abrupt exits preserve intervening `finally` cleanup, including awaited finalizers. |
| Generators and `yield` | Partial | Synchronous function declarations/expressions/methods, next/return/throw, yield*, finally and native continuations. Use concrete yield/completion/input contracts; completion results account for exhaustion. Generator.throw accepts Error; custom implicit protocol calls are checked. Async generators remain pending; scheduler.yield() is separate. See [guide](iterators-and-generators.md). |

## Values, operators, and standard library

Evidence: [scalar execution contract](spec/package-v1.md), [compiler expressions](../compiler/index.mjs), and [buffer guide](buffer-guide.md).

| Feature | Status | Current scope or missing work |
| --- | --- | --- |
| Numbers, strings, booleans, `null` | Implemented | Use [machine numeric types](numeric-types.md) in TypeScript. Ambiguous integer and floating writes need an annotation. String formatting differs from ECMAScript for some values. |
| Global native numeric types (`u8`/`i8` through `u64`/`i64`, `f32`/`f64`, `usize`/`isize`) | Implemented | Exact values, wrapping integer arithmetic, checked conversions, typed calls/containers/async/thread transfer and native LLVM arithmetic. Use `int` or `uint` for 32-bit integers and `f64` for binary64 precision. See [numeric types](numeric-types.md) and [conformance tests](../tests/primitives.test.mjs). |
| `undefined` | Implemented | Distinct from null in UVM13, including absent properties/arguments/results. Older packages retain their prior representation. |
| Arithmetic, comparisons, strict equality, assignments | Implemented | Supported scalar `+`, `-`, `*`, `/`, `%`, comparisons, `===`/`!==`, compound arithmetic assignments, and increment/decrement. |
| Template literals | Implemented | Includes interpolation of supported values. |
| Boolean `!`, `&&`, `\|\|`, nullish `??` | Implemented | Truthiness, operand-returning short circuit, and logical/nullish assignments. |
| Bitwise operators, shifts, exponentiation | Implemented | Integer operands follow the [numeric promotion rules](numeric-types.md#arithmetic-and-conversions). The promoted left operand selects the shift width. |
| Loose equality | Partial | `==`/`!=`, scalar coercion, object hooks and identity, nullish comparison, exact native-number comparison. Function-source/opaque-handle coercion, reentrant cyclic-array conversion, and some numeric-to-string formatting remain limited; see [semantics and limits](loose-equality.md). |
| Optional chaining | Partial | Each step after `?.` uses the same operation as the step without it. This covers objects, strings, arrays, tuples, typed arrays, `PackedArray`, `Buffer`, `DataView`, `SerialBuffer`, `Map`, `Set`, iterators, `Date`, `RegExp`, `Error`, `Promise` and calls. Skipped keys and arguments are not evaluated. A missing `?.[index]` is undefined, but a plain step after it checks the index. If the receiver is never absent, test such a read directly, for example with `??`. Opaque hardware handles need direct calls. |
| Runtime `typeof` and `instanceof` | Partial | Supported values and user classes; Error/AggregateError checks. No custom Symbol.hasInstance or arbitrary host constructors. |
| Static configuration objects and function tables | Implemented | Build-time resource configuration and supported function lookup. |
| Runtime objects and ordinary arrays/tuples | Partial | Mutable records, keys/prototypes, methods/accessors, indexed arrays, sparse slots, common edits/searches, map/filter/reduce/forEach/some/every/find/findIndex, and built-in iteration. No complete reflection, sorting, or arbitrary named array properties. See [library guide](libraries-guide.md). |
| `Map`, `Set` | Partial | Constructors from supported built-in and custom synchronous iterables, core lookup/mutation methods, size, forEach, keys/values/entries/next, insertion order, identity keys, and live iteration. Adaptive lookup uses a compact index when the budget allows. Built-in cursors normally advance in constant time. Weak collections, subclassing and set-algebra extensions remain unsupported. See [collections](collections-guide.md). |
| `Symbol` | Partial | Symbol.iterator/Symbol.asyncIterator, distinct property keys, descriptors, enumerable object copying and custom iterable protocols. General Symbol construction/registry and other well-known symbols remain pending. |
| `BigInt` | Partial | Exact `n` literals, construction, arithmetic/bitwise operations, comparisons, radix strings, chosen-width conversion, Map/Set keys and copied thread values; 4096-bit magnitude quota. No BigInt typed arrays, boxed values or custom prototypes; builtin failures remain fatal traps. See [BigInt guide](bigint-guide.md). |
| `RegExp` | Partial | Literals and static string constructors compile during the build; native `test`/`exec`, captures, `lastIndex`, reflection and `g`/`i`/`m`/`s`/`y`; string `match`, `search`, `replace` (templates/callbacks), and `split`. No runtime pattern compilation, lookaround/backreferences, Unicode flags, `matchAll` or `replaceAll`. See [regular expressions](regexp-guide.md). |
| `Math`, `JSON`, and string APIs | Partial | Core arithmetic/conversion, UTF-16 string indexing and common methods, plain-data JSON parse/stringify. No JSON callbacks/custom serialization or complete standard library. See [exact API list](libraries-guide.md#standard-library-subset). |
| Recoverable JSON input parsing | Implemented | `decode<T>` returns a typed result with a path and offset. `JSON.parse<T>` throws a catchable SyntaxError. Dynamic `tryParse` returns null-prototype objects. [Request parsing](collections-guide.md#recoverable-json-input) |
| Spread syntax | Partial | Ordinary object literals; array literals/source calls accept supported built-in iterables, including strings by code point and Map/Set iterators. Custom synchronous iterable spread is supported; JSX spread props remain pending. |

## Modules and ecosystem

Evidence: [module guide](modules-guide.md), [native library guide](native-libraries-guide.md), and [SDK naming compatibility tests](../tests/silicts-sdk.test.mjs).

| Feature | Status | Current scope or missing work |
| --- | --- | --- |
| Local source imports and re-exports | Implemented | Supported `.ts`/`.tsx`/`.js`/`.mjs` implementations, aliases, and reachable function linking. |
| Canonical and legacy SDK namespaces | Implemented | `@silicts/*` and `@uvm/*` share trusted declarations; generated library scopes are `@silicts-libs/*` and `@uvm-libs/*`. |
| Ordinary default imports/exports and namespace imports | Partial | Source exports and statically resolved namespace members; not complete dynamic module namespace reflection. PNG and static TrueType default imports remain supported. |
| Dynamic imports, CommonJS `require`, import cycles | Not implemented | Modules are resolved statically. |
| Imported top-level runtime effects | Implemented | Supported module initialization runs once in dependency order. Resource setup remains entry-level. |
| Arbitrary npm, Node.js, or browser APIs | Not implemented | No general Node or DOM environment. Adapt source to supported operations or provide explicit native bindings. |
| Existing C/C++ libraries | Partial | Trusted, generated bindings support selected signatures and targets. This does not automatically support every library API or JavaScript package. |

## Async, timers, and clocks

Evidence: [async guide](async-guide.md), [async tests](../tests/async.test.mjs), and [native async comparisons](../tests/async-aot.test.mjs).

| Feature | Status | Current scope or missing work |
| --- | --- | --- |
| Async functions, `await`, top-level `await` | Implemented | Includes supported closures and suspension/resumption in both interpreter and AOT. |
| `try` / `catch` / `finally` across `await` | Implemented | Explicit application throws/rejections follow the supported exception rules. |
| Promise executors, `Promise.resolve`, `Promise.reject` | Implemented | Supported settlement and awaiting; bounded tasks and Promise jobs. |
| Promise `.then`, `.catch`, `.finally` | Implemented | Queued reactions, Promise result adoption, explicit throw propagation, and finalizer settlement; shared interpreter/AOT scheduler. |
| Promise combinators | Partial | `all`, `race`, `allSettled`, `any` on ordinary arrays; `any` exposes AggregateError name/message/errors. Arbitrary iterables and thenable objects are unsupported. |
| Async native completion bridge | Implemented | Separate trusted registry, copied arguments, bounded owned completion queue, owner-thread Promise settlement, host cancellation, and stale-event rejection. Versioned typed metadata replies build fresh records/arrays without JSON text; old binding versions remain compatible. UVM15 adds opaque dynamic capabilities used by networking. No implicit application thread creation. See [native async guide](native-async-guide.md). |
| `setTimeout`, `setInterval`, `clearTimeout`, `clearInterval` | Implemented | Function callback plus optional delay; capture arguments in a closure. Overdue intervals coalesce. |
| Timer string handlers and extra callback arguments | Not implemented | For example, `setTimeout(fn, delay, arg)`. |
| Date timestamps, ISO strings, UTC operations | Partial | `Date.now`, `parse`, `UTC`, supported constructors, timestamp/ISO methods, and UTC getters. See the guide for exact accepted forms. |
| Local-time/locale Date APIs and mutation | Not implemented | No setters, calendar-component constructor, extended-year parsing, or non-ISO parsing. |
| Monotonic system microseconds | Implemented | `timer.getMicroseconds()` from `@silicts/system`; separate clock domain from `Date.now()`. |

## Binary memory

Evidence: [buffer guide and exact API list](buffer-guide.md), [buffer tests](../tests/buffer.test.mjs), and [Node comparison example](../tests/buffer-example.test.mjs).

| Feature | Status | Current scope or missing work |
| --- | --- | --- |
| Fixed `ArrayBuffer`, nine numeric typed arrays, `DataView` | Partial | Constructors, indexing, shared views, copying, and documented methods. Not the entire ECMAScript API. |
| Mutable `Buffer` | Partial | Allocation, text encodings, numeric fields, copying, comparison, and documented edits. Not the complete Node Buffer API. |
| `PackedArray<T>` and exact 64-bit byte fields | Implemented subset | Contiguous primitive elements, checked stores, copying/aliasing, iteration and thread transfer. DataView `getU64/getI64/setU64/setI64` and Buffer `read/writeUInt64/Int64LE/BE` preserve exact bits. Compiled `map`, `filter` and `reduce` preserve exact element kinds; simple expression callbacks inline. Arbitrary C struct layouts remain pending. See [packed memory](packed-memory-guide.md). |
| Exact C/C++ numeric bindings | Implemented subset | New generated ABI2 bindings preserve integer widths and f32/f64 bits; ABI1 remains available. Width assertions reject mismatched target ABIs; pointer ownership still needs explicit recipes. Host native and ESP32-S3 exact-value tests pass. See [ABI2](spec/native-library-abi-v2.md). |
| Numeric array literals for supported binary constructors/helpers | Implemented | Static binary-constructor inputs; PackedArray also accepts supported ordinary runtime numeric arrays with checked element conversion. Other dynamic array-to-binary conversions remain restricted. |
| Typed-array iteration | Implemented | Numeric views and Buffer support `for...of`, keys/values/entries and iterator next. DataView and raw ArrayBuffer are not iterable. |
| Typed-array callback methods and sorting | Partial | `map`, `filter` and `reduce` compile to bounded loops; simple expression callbacks can inline. Result element kinds and conversion rules are preserved. Sorting and mapping callbacks to `from` remain unsupported. See [compiled callback methods](packed-memory-guide.md#compiled-callback-methods). |
| Shared/resizable/detached storage and BigInt views | Not implemented | No `SharedArrayBuffer`, Atomics-based shared memory, or BigInt typed arrays. |
| Unsafe allocation, pooling, arbitrary ArrayLike inputs | Not implemented | No buffer subclasses or general collection coercions. |

## Errors, logging, and TSX

Evidence: [error guide](error-handling.md), [component composition](modules-guide.md#static-component-composition), [finally tests](../tests/finally.test.mjs), and [component tests](../tests/components.test.mjs).

| Feature | Status | Current scope or missing work |
| --- | --- | --- |
| Explicit throws, catches, rethrows, `finally` | Implemented | Includes cross-function propagation and finalizer ordering for supported completions. |
| Error objects | Partial | `new Error`, read-only name/message, identity, and checks; Promise.any exposes AggregateError errors. No arbitrary built-in error constructors, causes, stacks, mutation, or subclasses. |
| Catching fatal runtime traps | Not implemented | Current policy deliberately bypasses application `catch/finally` for resource limits and fatal driver/runtime failures; host cleanup still runs. |
| `console.log` and `console.error` | Partial | Supported values and bounded structured logs. No format placeholders, general object inspection, or other console methods. |
| Retained View/Text/Button/Image/Progress/Slider trees | Implemented | Supported static layout, scalar state, event handlers, and documented reactive bindings. Slider is horizontal, controlled by a 0–100 value and numeric `onChange`; tap/drag input, no custom range/step or vertical mode. |
| Native widget module | Implemented | `@silicts/widgets`: TextInput with native keyboard, Switch, Checkbox, Dropdown, Calendar, Chart, Gauge, ScrollView, TabView/Tab. Controlled typed events and bounded descriptors/data; native LVGL input and persistent objects. See [widgets guide](widgets-guide.md), [UVM19](spec/package-v19.md), and `tests/native-widgets.test.mjs`. This is a bounded subset of LVGL, not all LVGL APIs. |
| Canvas2D refs | Implemented subset | Module-level `createCanvasRef()` / `createRef<CanvasElement>()`, `<Canvas ref={...}>`, and persistent native `getContext("2d")` paths, curves, rectangles, fills, strokes, alpha, transforms and clips. Native bitmap/command queues are bounded; firmware selects the rasterizer only when used. No browser DOM, React hooks, Canvas text, gradients, drawImage or pixel access. [Canvas guide](canvas-guide.md), [UVM30](spec/package-v30.md). |
| Static display font families | Implemented subset | Imported `.ttf` faces in `style.fontFamily`, normal/bold pairs and inherited selection. Fonts follow embedded/external asset storage; MCU data stays flash-backed. No runtime family strings, automatic glyph subsetting, TTC, CFF/OTF, WOFF or variable fonts. [Font asset guide](font-assets-guide.md). |
| Firmware dependency selection | Partial | Headless firmware omits LVGL/fonts/display/touch. GUI firmware selects its panel, touch driver and advanced controls. ADC, LEDC, MCPWM, PCNT, RMT and GPIO interrupts now follow declared resources or linked backlight operations, with ELF checks for omitted drivers. Native libraries retain independent dependencies. GUI packages select font faces; new firmware omits legacy builtin font data and retains a small native symbol fallback. Basic controls, GPIO/UART/SPI/I2C and core services remain shared. Network/filesystem groups are independent; TLS/HTTPS, WebSocket and UDP follow linked imports, while base Wi-Fi/TCP/HTTP and selected board drives remain grouped. SSR snapshot code follows its native import; typed native-data support follows audio/network/filesystem capability selection. See [feature selection](firmware-features.md) and [size investigation](firmware-size-audit.md). |
| Touch calibration | Implemented | Optional `defaultTouch.orientation` and `createTouch({ orientation })`: axis swapping and independent X/Y mirroring before display rotation. Per-field application overrides; custom wiring does not inherit onboard calibration. Non-identity calibration uses [UVM20](spec/package-v20.md); earlier packages and logical simulator coordinates retain their behavior. [Display/touch guide](display-touch-guide.md). |
| Display brightness | Partial | `setBrightness(percent)` from `@silicts/display`; Hosyond GPIO45 PWM and simulator preview dimming. Reset restores 100%; hardware without an adapter fails explicitly. UVM18. [Display/touch guide](display-touch-guide.md). |
| Display rotation and attached touch | Implemented | `createDisplay({ width?, height?, rotation?, mirrorX?, mirrorY?, mirrorXY?, touch? })` attaches a separate `createTouch()` handle; both constructors accept omitted options. Matching board display defaults supply geometry/orientation per field; custom wiring needs explicit dimensions. Individual mirror options override the both-axis `mirrorXY` shorthand, then board defaults; explicit false is preserved. Mirrors are native-axis panel calibration independent of touch. Four clockwise orientations share logical touch coordinates. Static `getWidth()`, `getHeight()`, and `getRotation()` queries return resolved build configuration. GUI packages retain UVM17 orientation/calibration metadata; physical panel calibration still needs board testing. [Display/touch guide](display-touch-guide.md). |
| Static layout expressions | Implemented | Scalar constants, display metadata getters, arithmetic, comparisons, and conditional expressions resolve during compilation. Smart Hub adapts to its compiled viewport; reactive style changes and automatic runtime reflow remain unsupported. |
| Named child components | Implemented | Expanded at compile time, with state handles or static scalar props and per-instance state; Canvas refs can also forward through explicit props. |
| Dynamic JSX trees and list/conditional widget generation | Not implemented | `visible` can show/hide retained pages; it does not create or remove widgets. |
| Component children/slots and arbitrary props | Not implemented | No spread/destructured props, arbitrary object/function props, recursive composition, or async render functions. |
| General React compatibility | Not implemented | TSX is SilicTS's compile-time UI language, not a React runtime. |
| Server-side HTML rendering from JSX | Partial | Marked JSX/TSX compiles to request-time streaming functions for interpreter/LLVM/ESP32. Escaped HTML, synchronous components, fragments, bounded isolated in-memory props snapshots and lazy lists. Snapshot preflight preserves JSON normalization and byte/depth/value limits without whole-object text; no hydration, async components, raw HTML, or general React compatibility. See [SSR guide](ssr-guide.md). |
| Browser state and API updates | Partial | The Wi-Fi dashboard serves a deferred browser script with WebSocket status requests, HTTP JSON fallback, idempotent JSON GPIO commands, pending/error state and bounded polling. Initial HTML remains SSR and ordinary forms remain a fallback. No generic browser component runtime or hydration API. |
| Objects/buffers/handles in scalar `state(...)` | Not implemented | Keep supported non-scalar values in locals/closures where allowed; use scalar state to drive UI bindings. |

## Platform status, separate from language compatibility

Implementation status does not establish physical board performance or electrical behavior. Hardware APIs expose the subsets in their guides.

| Feature | Status | Details and evidence |
| --- | --- | --- |
| `.uvm` interpreter and LLVM AOT | Implemented | Shared semantics, verification, and format compatibility; [AOT guide](aot-guide.md) and [native comparisons](../tests/aot.test.mjs). |
| Firmware source locations | Implemented | Package-hashed source-map sidecars, TS line metadata in LLVM ELF output, and offline runtime-PC/native-backtrace decoding. Generated SSR locations are marked as generated; optimized/internal instructions may have no source line. [Debugging guide](debugging-and-profiling.md). |
| Memory, stack and function profiling | Partial | In firmware that reads console input (`--profile`, `--test-mode` or touch profiling; production firmware reads none), console `profile` reports managed/physical memory and main-task stack headroom; `--profile` adds per-function inclusive elapsed timing and async segment counts. Default timing hooks compile out. Inlined costs belong to callers; worker aggregation and CPU-cycle sampling are not implemented. [Profiling guide](profiling-guide.md). |
| Native scalar optimization | Partial | LLVM scalar locals/arithmetic with guarded inputs and bounded cancellation checkpoints; exact instruction budgets use the strict path. Proven nonnegative integer ranges use 32-bit instructions. ABI8 adds bounded pure numeric call-chain specialization and unboxed scalar records; eligible field and checked packed/binary-read results stay native. Dynamic operations retain checked helpers and strict native continuation without replaying effects. See [ABI8](spec/aot-abi-v8.md) and [physical measurements](native-performance.md). |
| Rust GTK4 simulator and LVGL renderer | Implemented | Compiled packages, Console, UI events, and hardware controls; [simulator guide](../platforms/desktop-rust/README.md). |
| ESP32-S3 reference firmware and upload tooling | Implemented | Experimental reference profile, firmware artifacts, and explicit upload; [firmware guide](firmware-guide.md). Hardware validation is a separate step. |
| Firmware console selection | Implemented | Build-time `--console uart\|usb\|none`, default UART0; selected pins/controllers are reserved and generated ESP-IDF configuration is verified. [Firmware guide](firmware-guide.md#console-destination). |
| Firmware core logging and CPU clock | Implemented | Build-time log levels from `none` through `verbose` (default `info`) and supported CPU frequencies (default highest, currently 240 MHz); resolved settings are verified. [Firmware options](firmware-guide.md#core-debug-level-cpu-clock-and-usb-dfu). |
| USB DFU runtime on boot | Partial | Optional, disabled by default. Host DETACH requests a restart into ROM DFU. Requires UART/none console and currently excludes Arduino-library builds. Cross-builds and host lifecycle tests pass; physical USB enumeration and ROM transition still need board testing. [DFU behavior](firmware-guide.md#core-debug-level-cpu-clock-and-usb-dfu). |
| LCDWIKI ES3C28P N16R8 board | Partial | ILI9341 display, PWM backlight, FT6336G input, and board-described flash/SD storage; [display example](../examples/display/README.md) and [filesystem guide](filesystem-guide.md). Physical storage media/wiring validation is separate from firmware linking. ES8311 mono PCM recording/playback and optional native MP3/AAC-LC playback are available through selected audio packages; multi-touch/gesture APIs remain unavailable. |
| GPIO, interrupts, ADC, LEDC/PWM, MCPWM, PCNT, RMT | Partial | Static `attachInterrupt(handler, trigger)` with rising/falling/both edges and synchronous callbacks; runtime `removeInterrupt()` disables the pin's interrupt and discards its queued callbacks. Runtime reattachment and level-triggered interrupts remain unsupported. See [GPIO workbench](gpios-guide.md). |
| Quadrature encoder input/output | Implemented subset | `pcnt.openEncoder()` provides signed x4 position; `rmt.openEncoder()` generates synchronized A/B signals with bounded finite bursts or continuous output. Shared controller/pin validation, interpreter/LLVM simulation and selected ESP32-S3 drivers. No index/Z input, runtime frequency change or mechanical debounce. Physical timing still requires board testing. See [encoder guide](encoder-guide.md) and [UVM22](spec/package-v22.md). |
| UART and desktop serial transports | Partial | `onData` buffers, transmit APIs, POSIX PTYs, explicit Windows COM pairs; Windows COM creation needs a compatible provider. See [serial guide](serial-guide.md). |
| Application Wi-Fi control | Partial | ESP-IDF AP/station startup/stop, bounded connection attempts, interface snapshots and queued state events. Desktop explicitly simulates Wi-Fi. Scanning/provisioning/reconnect policies remain later. Firmware links; physical radio validation is separate. See [networking](networking-guide.md). |
| Application TCP sockets | Partial | Real desktop/ESP32 IPv4 listen/connect/accept, bounded byte reads/writes, timeouts and close/reset cleanup through opaque handles. Connections accept bounded ASCII hostnames; listeners use local IPv4 addresses. TLS and UDP use separate modules below. No IPv6. Interpreter/actual LLVM loopback tests cover the stream API. See [networking](networking-guide.md). |
| DNS and hostname connections | Partial | `@silicts/net.lookup()` returns the first IPv4 address. TCP/TLS hostname connections share their connection deadline with DNS resolution; TLS verifies the original peer name. Desktop resolver workers and ESP32 callback slots remain bounded even after timeout/reset. No IPv6, IDN, general record queries, or enumeration of all answers. See [DNS guide](dns-guide.md). |
| Application HTTP servers and routing | Partial | Bounded HTTP/1.1 server, requests, streamed responses, literal/named routes, middleware, JSON/forms, HEAD, 404/405 and recovery. Optional HTTPS listeners share the same server API. The [Wi-Fi dashboard](../examples/wifi-server/README.md) demonstrates SSR, WebSocket status and JSON GPIO control without page reloads. No multipart or full Express compatibility. |
| Outbound HTTP / HTTPS clients | Partial | Separate `@silicts/http/client` and `@silicts/https/client` modules; bounded request bodies/headers, content-length/chunked/EOF response streaming, bounded text/JSON, explicit close and total request deadlines. HTTPS requires CA trust and peer-name/date verification. No redirects, pooling, cookies, decompression or full fetch compatibility; WebSocket clients use `@silicts/websocket/client`. Duplicate response headers are rejected in this initial subset. See [HTTP client guide](http-client-guide.md). |
| Application WebSocket connections | Partial | Server-side HTTP upgrades, bounded UTF-8 text/binary messages (default 4096, maximum 16384 bytes), fragmentation, ping/pong, close/terminate, optional Origin allowlist and subprotocol selection. One receive and one application send at a time; no compression/extensions. `@silicts/websocket/client` connects over verified TLS (`connect`) or any stream (`open`), masks frames natively, queues up to eight sends and receives messages up to a configurable bound (default 64 KiB, at most 1 MiB). See [protocol guide](network-protocols-guide.md#websocket-server), [client](network-protocols-guide.md#websocket-client), [protocol tests](../tests/websocket.test.mjs) and [client tests](../tests/websocket-client.test.mjs). |
| TLS / HTTPS / secure WebSockets | Partial | Verified IPv4 TLS client/server streams with explicit PEM trust/identity, hostname/date checks and trusted-time setup; clients accept IPv4 addresses or ASCII hostnames. Optional HTTPS and WSS server integration. Desktop uses rustls; ESP32 uses ESP-TLS/mbedTLS. No insecure bypass, mutual client-certificate authentication, certificate hot-reload or automatic time synchronization; `@silicts/sntp` sets the clock on request ([SNTP](network-protocols-guide.md#sntp-time)). See [protocol guide](network-protocols-guide.md#tls-streams) and [transport tests](../tests/network-transports.test.mjs); physical validation is separate. |
| Application UDP sockets | Partial | IPv4 unicast bind/send/receive, peer address/port, empty datagrams, truncation reporting, timeouts and close/reset cleanup. At most 4096 bytes per datagram; oversized sends are rejected. Resolve hostnames explicitly with `@silicts/net.lookup()`. No IPv6, multicast or broadcast configuration. See [protocol guide](network-protocols-guide.md#udp-datagrams), [example](../examples/udp/README.md) and [transport tests](../tests/network-transports.test.mjs). |
| Explicit application threads | Implemented | `Thread.spawn()` starts a desktop OS thread or ESP32 FreeRTOS task, with asynchronous join, cooperative stop, worker-local async scheduling and automatic firmware stack allocation. See [thread guide](thread-guide.md) and [example](../examples/thread/README.md). Device behavior still needs physical validation. |
| Thread synchronization and shared data | Partial | `Shared<T>.value/read/write/update`, Mutex, Notify, Signal and bounded SignalQueue. Scalars and bytes are copied through synchronized storage. Arbitrary shared managed objects, hardware-handle migration and unrestricted native-library calls from workers are unsupported. |
| SPI/I2C application transfers | Implemented | Bounded SPI transfer and I2C write/read/writeRead with reusable opaque handles, native ESP-IDF adapters, and queued simulation replies. Physical wiring/timing remains separately validated; see [bus guide](bus-libraries-guide.md). |
| GPIO mode changes | Implemented | `setMode()` / `getMode()` on an existing pin: input, pull-up, pull-down, push-pull output and open-drain output. Live mode controls writes and simulator input. A changed mode removes that pin's interrupt; reset restores declarations. See [GPIO modes](gpios-guide.md#changing-a-pins-mode). |
| Dynamic hardware resource creation | Not implemented | Configure resources in the entry; pass existing supported GPIO/bus/UART handles to source libraries. GPIO mode changes retain the original reservation and do not create resources. |
| I2S codec audio | Implemented subset | `@silicts/audio` async open/read/write/drain/volume/close and a synchronous `simulated` flag, selected ES8311 native DMA adapter and ES3C28P wiring. Mono S16LE, bounded chunks and hardware rates. GTK system mode supports OS microphone/speaker selection and bounded host conversion; silent/headless mode remains deterministic. MCU resampling is unavailable; compressed playback uses separate imports below. [Audio guide](audio-guide.md). |
| Native compressed audio | Implemented subset | `@silicts/audio/mp3` and `@silicts/audio/aac`: selected ESP32-S3 CPU decoders, bounded 64 KiB encoded ring, async write/finish/pause/info/volume/close, exclusive board speaker. MP3 and AAC-LC ADTS; GTK system mode uses portable Symphonia decoding and native CPAL output. No M4A/MP4 or HE-AAC; MCU resampling remains unavailable. [Audio guide](audio-guide.md#native-mp3-and-aac-playback). |
| Baseline JPEG/MJPEG | Implemented subset | Native ESP32-S3 software decoder; one ref-owned `Video` surface, bounded 60 KiB encoded frames, at most 153600 pixels, reusable double RGB565 PSRAM buffers and async owner-only publication. ESP32-S3 has no hardware video codec. Simulator JPEG decoding, progressive JPEG, H.264 and synchronized A/V are not implemented. [Video guide](video-guide.md). |
| Embedded/external assets with lazy loading | Partial | PNG input, compiled pixels, bounded image caching, and static TrueType font families in `style.fontFamily` are supported. Firmware font assets remain flash-backed; static image imports remain PNG. Compressed audio and baseline JPEG/MJPEG use separate decoder APIs; SVG imports remain unavailable. Application files use the separate filesystem API below. See [asset guide](assets-guide.md) and [font assets](font-assets-guide.md). |
| Application filesystem and board drives | Partial | Node-inspired `@silicts/fs` / `fs/promises`, bounded Promise/file-handle operations, flash FATFS, SD SPI/SDMMC and eMMC descriptions, private simulator directories, explicit mount/format and reset cleanup. UVM21 validates drive metadata; unused filesystem APIs omit its firmware worker/backends independently of networking and GUI. No Sync API, symlinks, watchers, recursive removal or full Node compatibility; physical formatting initially supports flash only. See [guide](filesystem-guide.md), [package format](spec/package-v21.md) and [tests](../tests/filesystem.test.mjs). Physical storage validation is reported separately. |
| Raw web assets and flash-backed HTTP streaming | Implemented | UVM15 preserves original public-file bytes in embedded/external storage; validates metadata/integrity, streams bounded 4 KiB ranges, and packs/copies declared sidecars for firmware/AOT. Whole resource sets are not preloaded. See [UVM15](spec/package-v15.md). |
| Cooperative yielding and watchdog control | Implemented | `scheduler.yield()` and documented watchdog ownership; [system guide](system-guide.md). |

## Simulator support for media and networking

Reviewed **2026-12-05**. The desktop simulator executes the compiled `.uvm` package through the interpreter and host adapters; it does not execute the ESP32 firmware image. Shared SDK syntax does not imply that every hardware service has a desktop implementation.

| Feature | Desktop simulator behavior | Still requires the device |
| --- | --- | --- |
| Canvas2D refs and packed batches | Real native LVGL/ThorVG rasterization of the supported paths, transforms, clips, persistent bitmap and `strokeLines(Float32Array)` batches. The same documented [Canvas subset](canvas-guide.md) applies; this is not the complete browser Canvas API. | ESP32 CPU/PSRAM costs, SPI transfer time and physical touch latency. |
| PCM audio | GTK system mode captures the selected OS microphone and plays through the selected output with bounded queues, conversion and callback pacing; `simulated` is false. Silent/headless mode retains zero capture and discarded output with `simulated` true. | Physical codec/I2S DMA behavior, wiring, MCU timing and acoustic quality. |
| MP3 / AAC | GTK system mode decodes MP3/AAC-LC ADTS and plays real PCM, with bounded input/output, pause/finish/cancel and actual frame counters. Silent/headless mode remains an unpaced byte sink with zero decoder metrics. | MCU decoder throughput, memory, I2S timing and underruns; desktop results do not establish device performance. |
| HTTP / HTTPS streaming | Real host TCP sockets and TLS, including body framing, bounded reads, per-read deadlines and close/cancellation. HTTPS verifies explicit CA trust, peer names and dates using the host clock unless overridden. [HTTP client guide](http-client-guide.md). | ESP32 network/heap costs and its trusted-clock setup. Both targets retain the documented protocol subset. |
| Wi-Fi | Simulated interface metadata; network requests use the PC's existing connection. No host radio reconfiguration or physical access point. | ESP32 association, AP mode, signal behavior and reconnect timing. |
| Video / MJPEG | Video refs and placeholder mounting work; bounded native MJPEG framing is testable. **JPEG presentation rejects with `ENOTSUP`**, so `playMjpeg` cannot display frames on desktop. [Video guide](video-guide.md). | Native JPEG decode, RGB565 presentation and end-to-end frame throughput. |
| Packaged resources / filesystem | Reads real packaged bytes and files in the simulator's private per-package drive directories. [Filesystem guide](filesystem-guide.md). | Flash/SD/eMMC controllers, physical storage timing and media failures. |

In the [Music example](../examples/music/README.md#simulator-behavior), GTK system mode decodes compressed files/radio and uses actual host playback counters and levels. Silent/headless mode remains a byte sink: PCM UI preview is paced explicitly, compressed files may finish at source-read speed, and a live stream may show `Playing` with `0:00` and stationary bars despite a working connection. See the [desktop audio guide](audio-guide.md#desktop-system-audio) for OS endpoint selection and test limitations.

Focused verification covered compiled Canvas refs/batches, PCM ownership, MP3/AAC sink lifecycle, real local HTTP/TLS streaming and native MJPEG framing/unsupported presentation: eight JavaScript tests passed. A separate native LVGL raster test confirmed Canvas batches update pixels without repeating layout. These checks validate the behavior above, not desktop/MCU performance equivalence. See [Canvas tests](../tests/canvas-context.test.mjs), [audio tests](../tests/audio.test.mjs), [decoder model tests](../tests/audio-decoders.test.mjs), [streaming tests](../tests/network-stream.test.mjs) and [Video tests](../tests/video.test.mjs).

## Runtime bounds and behavior differences

These are current restrictions, not missing syntax:

- Functions have at most 32 parameters/captures combined and 32 active call frames. Timers, Promises, callback values, captured cells, and suspended tasks each have documented limits; see [async limits](async-guide.md#implemented-language-subset).
- One binary backing allocation is capped at 1 MiB; combined managed payload is capped at 4 MiB. Ordinary containers are capped at 1,024 live values and arrays at 65,536 elements. These limits do not guarantee that a board has that much free memory.
- Reference counting reclaims acyclic storage. A bounded owner-thread collector reclaims unreachable object/closure/container cycles; oversized or temporarily borrowed graphs remain charged and unresolved Promise-adoption obligations stay rooted. Reset/disposal also sever deferred graphs. See [memory stability](memory-stability.md).
- Hardware setup and UART/GPIO callback registration are static entry-level operations. They cannot be moved into arbitrary runtime helper calls or used to detect physical device presence.
- Reactive bindings reject side effects, mutable binary-memory operations, async scheduling, and clock reads, including effects hidden in helper calls.
- Implicit coercion, formatting, reflection, and fatal-error handling have the compatibility differences described above. Passing a TypeScript check alone is insufficient. [UVM13](spec/package-v13.md) documents the shared value and call contract.

## Keeping this tracker current

1. Update the affected row in the same change that implements, restricts, or removes a feature. Use **Partial** while only part of an API works; describe exactly what remains missing.
2. Link the implementation guide and meaningful tests for the supported behavior. For compiler/runtime changes, check both interpreted and AOT behavior where applicable, including rejection tests and cleanup/exception behavior.
3. Update related guides and examples so they agree with the table. Keep language support, hardware implementation, and physical validation separate.
4. Refresh the review date after checking the affected implementation. Add an issue or PR link to a row when one exists; do not mark work implemented based only on a plan or successful TypeScript type checking.

The tables are manually maintained. Git history records status changes; the [package specifications](README.md#implement-the-platform) define binary/protocol contracts and the [vision](vision.md) describes longer-term goals.
