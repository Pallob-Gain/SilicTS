# Exact BigInt values

SilicTS supports the global `bigint` type, `123n` literals, and `BigInt(...)` without an import. Values remain exact beyond 64 bits. Arithmetic does not wrap unless you explicitly request a width with `BigInt.asIntN` or `BigInt.asUintN`.

```ts
const sequence: bigint = 18446744073709551616n;
const next = sequence + 1n;
console.log(next);                         // 18446744073709551617
console.log(BigInt.asUintN(64, next));      // 1
console.log((sequence * sequence).toString(16));
```

This is separate from the [fixed-width native numeric types](numeric-types.md). Prefer `u32`, `i32`, `u64`, or the other native types when their width matches the application: those types have predictable wrapping and better opportunities for direct native arithmetic. Ordinary `number` remains IEEE binary64.

## Supported operations

- Decimal, hexadecimal, binary and octal `n` literals, including source numeric separators.
- `BigInt(value)` from a BigInt, integer string, boolean, or finite integral number. Native fixed-width integer arguments retain all their bits; they do not pass through binary64 first.
- `+`, `-`, `*`, `/`, `%`, `**`, unary `-`, `&`, `|`, `^`, `~`, `<<`, `>>`, and their supported compound assignments.
- Prefix/postfix `++` and `--`, including `any` locals and ordinary properties. Dynamic updates convert numeric strings before producing the postfix result and preserve BigInt or native primitive kinds.
- Strict and loose equality, ordered comparisons, `typeof`, truthiness, explicit `Number` and `String` conversions, string concatenation, `.valueOf()`, and `.toString(radix)` for bases 2 through 36.
- `BigInt.asIntN(bits, value)` and `BigInt.asUintN(bits, value)`.
- Storage in ordinary arrays, objects, closures, async registers, and real-thread copied values. `Map` and `Set` compare BigInt keys by integer value; `1n` and `1` remain different keys.

Division truncates toward zero, and the remainder has the dividend's sign. Bitwise operations use signed, conceptually unbounded two's-complement semantics. A negative shift count reverses the direction. Large right shifts produce `0n` or `-1n` without allocating a huge result.

```ts
console.log(-7n / 3n);                  // -2
console.log(-7n % 3n);                  // -1
console.log(-7n >> 1n);                 // -4
console.log(8n << -2n);                 // 2
console.log((1n as any) == 1);                   // true
console.log((1n as any) === 1);         // false
console.log(9007199254740993n > 9007199254740992); // true
```

A BigInt/number comparison compares their mathematical values without rounding the BigInt to `number`. A BigInt/string comparison parses the integer string exactly. `BigInt(9007199254740993)` cannot recover precision already lost when that source value became a JavaScript number; use `9007199254740993n` or `BigInt('9007199254740993')`.

Mixed arithmetic such as `1n + 1` is rejected. Use `1n + BigInt(1)` or explicitly convert the BigInt with `Number(...)`, accepting possible rounding. Unary `+` and unsigned `>>>` are not defined for BigInt. Division by zero, negative exponents, invalid integer strings and nonintegral numeric construction also fail.

## JSON and native boundaries

`JSON.stringify` rejects a BigInt, including one inside an array or object. Convert it to a decimal string explicitly and reconstruct it after parsing:

```ts
const text = JSON.stringify({ sequence: sequence.toString() });
const record = JSON.parse(text);
const restored = BigInt(record.sequence);
```

There is no implicit BigInt conversion at an existing `number`-based native API. External C/C++ ABI2 fixed-width fields remain `u64`, `i64`, and other explicit primitive types; this change does not expose a variable-size integer layout to C. `BigInt64Array`, `BigUint64Array`, boxed `Object(1n)` and BigInt prototype customization are not included.

`BigInt` constructor object coercion and full reflective built-in method semantics are not provided. Use scalar arguments; `valueOf` and `toString` require an actual BigInt receiver, regardless of a TypeScript assertion. Existing ordinary object conversion hooks remain available to loose equality. Mixed `number | bigint` receivers must be narrowed with `typeof value === 'bigint'` before `.toString()` or `.valueOf()`; Number instance methods are not implemented. A union containing only BigInt literal types is supported. Arbitrary `any` method calls still use the existing ordinary-object method restrictions.

## Resource limits and firmware behavior

The magnitude quota is **4096 bits per value**, not a fixed-width representation: exceeding it faults instead of wrapping. Width arguments to `asIntN`/`asUintN` are bounded to 4096. A valid oversized integer string used by construction or comparison also faults; malformed comparison strings produce the ordinary unequal/unordered result.

The compiler parses literals once and writes canonical sign/magnitude constants into UVM33 (`UVMX`). The normal package loader rejects invalid signs, redundant leading bytes, negative zero and oversized constants. The simulator and LLVM firmware execute the same value operations. Older packages keep their existing versions and numeric behavior.

Small values fit inline in an `i64`; checked arithmetic promotes to immutable reference-counted limbs only when needed and returns to inline storage when possible. The wrapper fits within the existing `Value` payload, enforced at compilation on the host and MCU. Larger values use pinned `num-bigint` 0.4.6. Shifts and exponentiation validate growth before large work; arithmetic intermediates are bounded. Large payloads participate in the existing combined storage accounting, conservatively charging aliases. Cross-thread transfers copy owned bytes and reconstruct a value on the receiving owner; no `Rc` crosses threads.

The MCU `bigint` Cargo feature and its dependencies are selected only when the verified package contains BigInt constants or BigInt-specific value operations. Generic dynamic increment alone does not select them. Programs that do not use BigInt retain the ordinary arithmetic path and omit this support from their firmware build.

Invalid built-in operations and quota failures follow SilicTS's existing **fatal runtime-trap** policy. They are not currently catchable JavaScript `TypeError`/`RangeError` instances. Direct TypeScript diagnostics may reject invalid expressions before package generation.

## Validation

`tests/bigint.test.mjs` compares ordinary BigInt results with Node, checks exact arithmetic above 64 bits, promotion/demotion, coercion, object hooks, Map/Set keys, errors, package-version rejection and quota boundaries. Its native tests compare LLVM O0/O2 execution and instruction-budget behavior with the interpreter. Runtime unit tests cover binary constants and the integer engine's boundaries. Desktop checks establish semantics; they do not measure MCU throughput or memory use.
