# Ordinary values and source libraries: package v13

Status: experimental implemented runtime contract. UVM13 extends [UVM12](package-v12.md) with distinct `undefined`, bounded ordinary objects and arrays, shared library operations, and receiver/rest metadata for source functions. Older package encodings and their existing behavior remain supported.

## Encoding

The existing 16-byte header has magic **`UVMD`**, numeric format and package ABI version **13**, payload length, and CRC-32. Multi-byte integers remain little-endian. No application source is evaluated by the runtime or simulator.

Constant tag **4** represents `undefined` and has no payload. Tags 0–3 retain their original meanings; tag 4 is rejected in older versions. Objects, arrays, functions, classes, and native handles cannot appear in the constant pool.

After the UVM12 peripheral and GPIO callback tables, append:

1. A u16 count equal to the number of functions.
2. For each function in table order, a u8 flags field followed by a u8 rest-slot field.

Only flags bit 0 is defined: the function receives a JavaScript `this` value. Other bits are rejected. The rest slot is **255** when absent; otherwise it is the absolute argument register index, including captured cells and a possible receiver. A rest slot must be the function's last argument slot. Total arity still includes captures, receiver, fixed parameters, and the single rest-array parameter; the existing 32-slot bound remains.

The frame order is captures, receiver when applicable, fixed arguments, then a rest-array slot when applicable. Ordinary dynamic invocation pads missing arguments with `undefined`, ignores surplus arguments without a rest parameter, and copies remaining arguments into a new ordinary array for rest parameters. It checks the bounded argument count before allocation. Legacy functions retain their previous calling behavior.

## Instructions

Instructions retain the eight-byte `opcode:u8, a:u8, b:u16, c:u32` layout.

| Opcode | Name | Operands |
| --- | --- | --- |
| 55 | `VALUE_OP` | `a` destination, `b` operation ID, `c` argument window |
| 56 | `INVOKE_ARRAY` | `a` destination, `b` callable register, `c` argument-array register |
| 57 | `INVOKE_METHOD` | `a` destination, `b` callable register, `c` window containing receiver followed by arguments |
| 58 | `INVOKE_METHOD_ARRAY` | `a` destination, `b` callable register, `c` window containing exactly receiver and argument array |
| 59 | `PROMISE_OP` | `a` destination, `b` Promise operation ID, `c` argument window |

Argument windows use the existing low-16-bit first register and high-16-bit count encoding. All references, suboperation arities, version requirements, and definite initialization are validated before execution. Method invocations pass their receiver only to functions flagged to receive it; arrows ignore the supplied receiver. An ordinary invocation supplies `undefined` for a receiver-aware function. Direct `CALL` and `ASYNC_CALL` still receive compiler-normalized frames matching their declared arity.

The invocation operations propagate explicit application throws through normal catch/finally edges. Calls to asynchronous functions return their managed Promise; await still suspends through the established UVM10 continuation mechanism.

## Ordinary value operations

All operations are implemented in `runtime/src/values.rs`. Both execution paths invoke the same operations. Missing properties and absent array elements read as `undefined`; object and array equality compares identity.

| IDs | Operations |
| --- | --- |
| 0 | New object with a prototype object or null |
| 1–4 | Read property, assign property, test inherited property presence, enumerate own enumerable keys |
| 5 | Construct ordinary array from arguments |
| 6–16 | Array push, pop, shift, unshift, slice, splice, indexOf, includes, join, reverse, concat |
| 17 | Assign own enumerable data properties from source objects |
| 18–19 | Resolve a property's getter/setter callable through the prototype chain |
| 20 | Define accessor: object, key, getter, setter, optionally enumerable and configurable flags |
| 21–23 | Get prototype, set prototype, test whether a prototype occurs in an object's chain |
| 24 | Define data property: object, key, value, writable, enumerable, configurable |
| 25 | Delete a configurable property or indexed array element |
| 26–29 | Create branded class value, retrieve its initializer, test class brand, test object/function value |
| 30–31, 45–46 | Define, read, assign, and test a private slot using an unforgeable object identity as its brand |
| 47–48 | Test array identity; test own-property membership (separate from inherited `in` lookup) |
| 32–36 | JavaScript truthiness, nullish test, typeof, primitive numeric conversion, string conversion |
| 37–44 | Bitwise AND/OR/XOR/NOT, signed left/right shifts, unsigned right shift, exponentiation |
| 64–79 | String length, charAt, charCodeAt, slice, substring, indexOf, includes, startsWith, endsWith, trim, lower/upper case, split, literal replace, repeat, fromCharCode |
| 96–115 | abs, floor, ceil, round, trunc, min, max, sqrt, sign, sin, cos, tan, log, exp, imul, clz32, Number.isFinite, Number.isNaN, parseInt, parseFloat |
| 128–129 | JSON stringify and parse for ordinary records, arrays, and primitives |

The verifier's `valid_value_operation` is the definitive operation/arity table. Array `join` takes two arguments. Operations with optional source arguments still receive their documented fixed slots, filled with `undefined` where applicable. Collection construction and selected variadic operations retain the 32-argument window bound.

Ordinary object keys are strings or numbers converted to strings. Numeric array indices and `length` are supported; arbitrary named properties on arrays are not. Array holes remain distinct from stored `undefined` for property presence and `indexOf`; `includes` treats holes as undefined. Enumeration visits integer-index keys in ascending order, followed by other keys in insertion order.

Getter/setter lookup itself does not execute application code. The compiler uses normal invocation instructions to call an accessor with its receiver, so its exceptions and execution budgets use normal function semantics. Direct data reads/writes reject accidental accessor bypass. A setter-only property reads as `undefined`. Property assignment respects inherited setters through compiler dispatch and rejects read-only data properties. Prototype cycles are rejected.

A class is an object with an internal, unforgeable initializer reference. It has a non-writable, non-enumerable, non-configurable `prototype` property and optionally inherits static properties from its base class. `typeof` reports `function` for a branded class. The class initializer is called through compiler-generated construction code; ordinary invocation cannot call a class as a normal function. Instance layout, superclass initialization, and decorators are lowered by the compiler using these shared operations.

Private slots are separate from string-keyed properties. Their brand is a runtime object identity, not a matching user property name. They are not enumerable and are not inherited through prototypes. Defining a slot twice or reading/assigning through the wrong brand fails. Slot payloads and brand references participate in the same memory quota and cycle cleanup as ordinary properties.

## Promise operations

`PROMISE_OP` schedules bounded reactions using the same ordered microtask queue as await and Promise adoption. It does not call user handlers synchronously.

| Operation | Arguments |
| --- | --- |
| 0 `then` | Source Promise, fulfillment callback or undefined, rejection callback or undefined |
| 1 `finally` | Source Promise, finalizer callback or undefined |
| 2 `all` | Ordinary array |
| 3 `race` | Ordinary array |
| 4 `allSettled` | Ordinary array |
| 5 `any` | Ordinary array |

Missing/non-callable handlers pass the source completion through. Handler returns resolve or adopt the result Promise; explicit throws reject it. `finally` uses a separate preservation reaction and Promise adoption, retaining both the original result and JavaScript microtask ordering. Combinators observe all inputs when registered, preserve input order where required, and do not cancel remaining inputs after early completion. Ordinary values and holes are normalized through the built-in Promise resolution mechanism. Arbitrary thenables and custom iterables are not supported.

The scheduler bounds pending reactions to 256, in addition to its existing 256-live-Promise limit. A group accepts at most 256 inputs and can reach the shared limits earlier. Reactions retain callback captures and intermediate results until completion or cleanup. Reset, disposal, and panic discard all pending reactions. Unhandled rejection detection runs after ready microtasks drain. `any` creates an Error-branded `AggregateError`; ordinary property reads expose its read-only `name`, `message`, and input-order `errors` array.

UVM13 binary-memory operations translate the older null result sentinel into `undefined` for missing indexed values and void methods. Legacy packages preserve their original representation; actual null values such as an invalid Date's `toJSON()` result remain null.

## Bounds, ownership, and compatibility limits

- At most **1,024** ordinary objects and arrays may remain alive together. An object has at most 65,536 properties; an array's length is at most 65,536. The combined memory quota usually imposes a lower practical bound.
- Container slots, property names, and stored strings count against the same **4 MiB** managed storage budget as active/suspended strings, binary backing stores, and retained async values. Shared containers are charged once; copied strings remain conservatively charged at each owning location.
- Prototype traversal is bounded to **64** levels. JSON traversal and array string conversion are bounded to **32** nested levels. Strings remain bounded to 65,536 UTF-8 bytes.
- Acyclic containers use reference counting. The current runtime also uses a [bounded owner-thread cycle collector](../memory-stability.md), without changing the package encoding. Deferred graphs remain charged until a later successful pass or reset/disposal/panic cleanup. Final cleanup severs registered container, captured-cell and Promise edges even when the graph exceeds the ordinary collection bounds.
- String indexing and lengths use UTF-16 code units. The underlying string representation remains valid UTF-8: operations that would produce an isolated surrogate explicitly reject it. Full JavaScript string conformance is not claimed.
- JSON supports plain data records, arrays, and primitive values. Replacers, revivers, spacing, custom `toJSON`, accessor execution, and arbitrary host objects are outside this contract. Cycles and malformed JSON fail predictably.
- Invalid built-in operations follow the current fatal-runtime-trap policy; they are not automatically catchable JavaScript TypeError/RangeError/SyntaxError values. Explicit throws from source functions and accessors remain catchable.
- Objects, arrays, functions, and hardware handles remain excluded from scalar reactive `state`. Mutating collections and opaque property reads are forbidden in reactive bindings. Pure scalar operations 32–44, 47, 64–75, 77–79, and 96–115 are permitted, including through pure helpers.

## AOT and validation

AOT ABI v2 gains fixed entry points for `value_op`, `invoke_array`, `invoke_method`, `invoke_method_array`, and `promise_op`. Generated LLVM still contains native control flow and direct runtime-operation calls; it does not enter a bytecode interpreter. Queued callbacks invoke the corresponding compiled function pointer when the scheduler runs them. The compiled-program fingerprint includes undefined constants and UVM13 function flags/rest metadata, preventing attachment to mismatched packages.

Tests cover reference identity, prototypes and descriptors, sparse arrays, JavaScript 32-bit arithmetic, Unicode boundaries, JSON rejection, cycle cleanup, allocation quotas, malformed operation metadata, and native/interpreter comparison with Node.js as an independent oracle.
