# SilicTS feature implementation tracker

Last reviewed: **2026-11-28**.

This is the living checklist for implemented and missing TypeScript/JavaScript features in SilicTS. It describes the current compiler and runtime, not a promise of full TypeScript, ECMAScript, Node.js, or React compatibility. The interpreter and LLVM AOT use the same supported language frontend; native compilation does not enable additional syntax.

| Status | Meaning |
| --- | --- |
| Implemented | Works within the scope described in the row and linked guide. |
| Partial | A useful subset works, with missing forms or differences from normal JavaScript. |
| Not implemented | No supported implementation. Notes distinguish missing work from intentional restrictions. |

Type checking and editor completion are not proof of runtime support. SilicTS first uses TypeScript's checker, then validates and lowers its supported subset. A declaration can appear in autocomplete and still fail the SilicTS build. Missing rows are not an implementation schedule, and an unlisted API should not be assumed to work.

## TypeScript types and declarations

Evidence: [module analysis](../compiler/modules.mjs), [compiler checks and lowering](../compiler/index.mjs), and [module guide](modules-guide.md).

| Feature | Status | Current scope or missing work |
| --- | --- | --- |
| Type annotations, interfaces, type aliases, unions | Implemented | Checked by TypeScript and erased; the resulting runtime values must still be supported. |
| Generic type aliases, conditional/mapped types, type queries | Implemented | Type-only use can be checked and erased. This does not add generic runtime functions or runtime `typeof`. |
| Named type-only imports and exports | Implemented | Erased after type checking. |
| `let` and `const` declarations | Implemented | Simple names with initializers; supported lexical scope and captures. Imported runtime constants must be inert configuration or supported static function tables. |
| `var` and destructuring declarations | Not implemented | Includes object and array destructuring. |
| Type assertions: `value as Type` | Not implemented | Not erased by the current expression lowering. |
| `satisfies` and non-null assertions (`value!`) | Not implemented | Distinct from supported Boolean negation (`!value`). |
| `enum`, `const enum`, runtime `namespace` | Not implemented | Declarations that require these lowering rules are rejected. |
| User-defined classes and custom instances | Not implemented | Includes inheritance, constructors, accessors, private fields, and decorators. Built-in constructors listed below are separate supported cases. |
| `any` runtime values | Not implemented | `any` cannot bypass the supported-value checks. |
| `unknown` values | Partial | Supported catch values and applicable narrowing; not arbitrary unknown objects. |

## Functions and control flow

Evidence: [module guide](modules-guide.md), [async guide](async-guide.md), [loop tests](../tests/loops.test.mjs), and [function/module tests](../tests/modules.test.mjs).

| Feature | Status | Current scope or missing work |
| --- | --- | --- |
| Named functions, calls, returns, recursion | Implemented | Supported argument/result types; bounded call depth and register storage. |
| Arrow functions, function expressions, lexical closures | Implemented | Supported UVM10 contexts; captured variables use shared cells. Static UI/UART roots retain their documented startup-capture restrictions. |
| Nested named function declarations | Not implemented | Use a supported local arrow or function expression. |
| Generic functions and overload declarations | Not implemented | Generic type aliases are a separate implemented type-only feature. |
| Default, optional, rest, or destructured parameters | Not implemented | Function parameters must be simple required names. |
| `if` / `else`, conditional expressions (`condition ? a : b`) | Implemented | Boolean conditions; declared static resource handles have a special truthiness rule. |
| Classic `for` and `while` | Implemented | Unlabelled `break`/`continue`, lexical loop variables, and applicable `finally` cleanup. There is no default instruction cap; explicit budgets remain available. |
| `switch` and `do...while` | Not implemented | No lowering for these statements. |
| `for...of`, `for...in`, iterators | Not implemented | Includes async iteration. Use indexed loops with supported binary collections. |
| Labels and labelled `break`/`continue` | Not implemented | Unlabelled loop exits work. |
| Generators and `yield` | Not implemented | `scheduler.yield()` is a separate SDK operation, not generator syntax. |

## Values, operators, and standard library

Evidence: [scalar execution contract](spec/package-v1.md), [compiler expressions](../compiler/index.mjs), and [buffer guide](buffer-guide.md).

| Feature | Status | Current scope or missing work |
| --- | --- | --- |
| Numbers, strings, booleans, `null` | Implemented | Numbers use f64. String/number formatting is not complete ECMAScript conformance. |
| `undefined` | Partial | Accepted in supported contexts but currently represented internally as null; it is not a distinct fully conforming JavaScript value. |
| Arithmetic, comparisons, strict equality, assignments | Implemented | Supported scalar `+`, `-`, `*`, `/`, `%`, comparisons, `===`/`!==`, compound arithmetic assignments, and increment/decrement. |
| Template literals | Implemented | Includes interpolation of supported values. |
| Boolean `!`, `&&`, `\|\|` | Implemented | Boolean operands; no general JavaScript truthiness or operand-returning coercion behavior. |
| Bitwise operators and shifts | Not implemented | `&`, `\|`, `^`, `~`, `<<`, `>>`, `>>>`, and corresponding assignments. |
| Exponentiation, loose equality, nullish coalescing | Not implemented | `**`, `==`/`!=`, `??`, and associated assignment forms. |
| Optional chaining | Not implemented | Optional property access, indexing, and calls. |
| Runtime `typeof` and general `instanceof` | Not implemented | `instanceof Error` is implemented. TypeScript type queries are a separate type-only case. |
| Static configuration objects and function tables | Implemented | Inert compile-time data and named function lookup; not general mutable runtime objects. |
| General runtime objects, ordinary arrays/tuples | Not implemented | Includes arbitrary property mutation and ordinary array methods such as `push`, `map`, `filter`, and `reduce`. |
| `Map`, `Set`, `Symbol`, `BigInt`, `RegExp` | Not implemented | These runtime values and their general APIs are unavailable. |
| General `Math`, `JSON`, and string APIs | Not implemented | Examples: `Math.abs`, `JSON.stringify`, `String(value)`, string `.length`, and `.toLowerCase()`. Supported Buffer text APIs are separate. |
| General spread syntax | Not implemented | Object/array spreads, spread calls, and JSX spread props. |

## Modules and ecosystem

Evidence: [module guide](modules-guide.md), [native library guide](native-libraries-guide.md), and [SDK naming compatibility tests](../tests/silicts-sdk.test.mjs).

| Feature | Status | Current scope or missing work |
| --- | --- | --- |
| Local `.ts`/`.tsx` named imports and re-exports | Implemented | Aliases and reachable helper linking; imported modules contain inert declarations. |
| Canonical and legacy SDK namespaces | Implemented | `@silicts/*` and `@uvm/*` share trusted declarations; generated library scopes are `@silicts-libs/*` and `@uvm-libs/*`. |
| Ordinary default imports/exports and namespace runtime imports | Not implemented | Relative PNG default imports are an implemented asset-specific exception. |
| Dynamic imports, CommonJS `require`, import cycles | Not implemented | Modules are resolved statically. |
| Imported top-level runtime effects | Not implemented | Application entry startup is supported; imported modules do not run arbitrary initialization code. |
| Arbitrary npm, Node.js, or browser APIs | Not implemented | No general Node or DOM environment. Adapt source to supported operations or provide explicit native bindings. |
| Existing C/C++ libraries | Partial | Trusted, generated bindings support selected signatures and targets. This does not automatically support every library API or JavaScript package. |

## Async, timers, and clocks

Evidence: [async guide](async-guide.md), [async tests](../tests/async.test.mjs), and [native async comparisons](../tests/async-aot.test.mjs).

| Feature | Status | Current scope or missing work |
| --- | --- | --- |
| Async functions, `await`, top-level `await` | Implemented | Includes supported closures and suspension/resumption in both interpreter and AOT. |
| `try` / `catch` / `finally` across `await` | Implemented | Explicit application throws/rejections follow the supported exception rules. |
| Promise executors, `Promise.resolve`, `Promise.reject` | Implemented | Supported settlement and awaiting; bounded tasks and Promise jobs. |
| Promise `.then`, `.catch`, `.finally` | Not implemented | Use `await` with language-level `try`/`catch`/`finally`. |
| Promise combinators and arbitrary thenables | Not implemented | Includes `all`, `race`, `allSettled`, and `any`. |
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
| Numeric array literals for supported binary constructors/helpers | Implemented | These special inputs do not provide ordinary runtime arrays. |
| Typed-array iterators, callback methods, sorting | Not implemented | Includes `map`, `filter`, `reduce`, `sort`, and mapping callbacks to `from`. |
| Shared/resizable/detached storage and BigInt views | Not implemented | No `SharedArrayBuffer`, Atomics-based shared memory, or BigInt typed arrays. |
| Unsafe allocation, pooling, arbitrary ArrayLike inputs | Not implemented | No buffer subclasses or general collection coercions. |

## Errors, logging, and TSX

Evidence: [error guide](error-handling.md), [component composition](modules-guide.md#static-component-composition), [finally tests](../tests/finally.test.mjs), and [component tests](../tests/components.test.mjs).

| Feature | Status | Current scope or missing work |
| --- | --- | --- |
| Explicit throws, catches, rethrows, `finally` | Implemented | Includes cross-function propagation and finalizer ordering for supported completions. |
| Error objects | Partial | `new Error`, read-only `name`/`message`, identity, and `instanceof Error`. No causes, stacks, mutation, or subclasses. |
| Catching fatal runtime traps | Not implemented | Current policy deliberately bypasses application `catch/finally` for resource limits and fatal driver/runtime failures; host cleanup still runs. |
| `console.log` and `console.error` | Partial | Supported values and bounded structured logs. No format placeholders, general object inspection, or other console methods. |
| Retained View/Text/Button/Image/Progress trees | Implemented | Supported static layout, scalar state, event handlers, and documented reactive bindings. |
| Named child components | Implemented | Expanded at compile time, with state handles or static scalar props and per-instance state. |
| Dynamic JSX trees and list/conditional widget generation | Not implemented | `visible` can show/hide retained pages; it does not create or remove widgets. |
| Component children/slots and arbitrary props | Not implemented | No spread/destructured props, arbitrary object/function props, recursive composition, or async render functions. |
| General React compatibility | Not implemented | TSX is SilicTS's compile-time UI language, not a React runtime. |
| Objects/buffers/handles in scalar `state(...)` | Not implemented | Keep supported non-scalar values in locals/closures where allowed; use scalar state to drive UI bindings. |

## Platform status, separate from language compatibility

Implementation status does not establish physical board performance or electrical behavior. Hardware APIs expose the subsets in their guides.

| Feature | Status | Details and evidence |
| --- | --- | --- |
| `.uvm` interpreter and LLVM AOT | Implemented | Shared semantics, verification, and format compatibility; [AOT guide](aot-guide.md) and [native comparisons](../tests/aot.test.mjs). |
| Rust GTK4 simulator and LVGL renderer | Implemented | Compiled packages, Console, UI events, and hardware controls; [simulator guide](../platforms/desktop-rust/README.md). |
| ESP32-S3 reference firmware and upload tooling | Implemented | Experimental reference profile, firmware artifacts, and explicit upload; [firmware guide](firmware-guide.md). Hardware validation is a separate step. |
| GPIO, interrupts, ADC, LEDC/PWM, MCPWM, PCNT, RMT | Partial | Documented bounded APIs; GPIO callbacks are synchronous. See [GPIO workbench](gpios-guide.md). |
| UART and desktop serial transports | Partial | `onData` buffers, transmit APIs, POSIX PTYs, explicit Windows COM pairs; Windows COM creation needs a compatible provider. See [serial guide](serial-guide.md). |
| SPI/I2C application transfers and dynamic resource creation | Not implemented | Static wiring and supported display/native-library integrations exist; general SDK transfers and runtime resource factories do not. |
| Embedded/external assets with lazy loading | Partial | Supported PNG input, compiled pixels, and bounded caching; SVG/JPEG, fonts, audio, and general application file APIs are unavailable. See [asset guide](assets-guide.md). |
| Cooperative yielding and watchdog control | Implemented | `scheduler.yield()` and documented watchdog ownership; [system guide](system-guide.md). |

## Runtime bounds and behavior differences

These are current restrictions, not missing syntax:

- Functions have at most 32 parameters/captures combined and 32 active call frames. Timers, Promises, callback values, captured cells, and suspended tasks each have documented limits; see [async limits](async-guide.md#implemented-language-subset).
- One binary backing allocation is capped at 1 MiB; combined managed payload is capped at 4 MiB. These limits do not guarantee that a board has that much free memory.
- Hardware setup and UART/GPIO callback registration are static entry-level operations. They cannot be moved into arbitrary runtime helper calls or used to detect physical device presence.
- Reactive bindings reject side effects, mutable binary-memory operations, async scheduling, and clock reads, including effects hidden in helper calls.
- `undefined`, implicit coercion, formatting, and fatal-error handling have the compatibility differences described above. Passing a TypeScript check alone is insufficient.

## Keeping this tracker current

1. Update the affected row in the same change that implements, restricts, or removes a feature. Use **Partial** while only part of an API works; describe exactly what remains missing.
2. Link the implementation guide and meaningful tests for the supported behavior. For compiler/runtime changes, check both interpreted and AOT behavior where applicable, including rejection tests and cleanup/exception behavior.
3. Update related guides and examples so they agree with the table. Keep language support, hardware implementation, and physical validation separate.
4. Refresh the review date after checking the affected implementation. Add an issue or PR link to a row when one exists; do not mark work implemented based only on a plan or successful TypeScript type checking.

The tables are manually maintained. Git history records status changes; the [package specifications](README.md#implement-the-platform) define binary/protocol contracts and the [vision](vision.md) describes longer-term goals.
