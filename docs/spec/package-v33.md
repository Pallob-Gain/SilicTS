# uVM package v33: BigInt and precompiled regular expressions

SilicTS code and documentation; project license not selected.

UVM33 uses magic `UVMX` and numeric version 33. It retains the v32 sections and AOT ABI v7. Reachable BigInt or RegExp operations/constants and dynamic ToNumeric increment/decrement require this version. Dynamic increment alone does not enable the MCU BigInt implementation. Labels and supported `for await...of` use existing control-flow and Promise instructions and do not independently increase the package version.

## Constant pool

Existing tags 0–5 retain their meanings. Two new tags are permitted only in v33 or later:

| Tag | Payload | Meaning |
| --- | --- | --- |
| 6 | `u8 sign`, `u16 length`, `length` magnitude bytes | Exact BigInt; unsigned little-endian magnitude, sign 0 or 1. |
| 7 | `u32 length`, compiled program bytes | Immutable RegExp template, never a mutable RegExp instance. |

BigInt magnitudes have at most 512 bytes (4,096 bits). Zero has sign 0 and an empty magnitude; negative zero, a redundant high zero byte, invalid signs and oversized encodings are rejected. The runtime keeps small values inline and owns larger immutable limbs. Numeric `number` and fixed-width primitive tags are unchanged.

A RegExp template uses the bounded `RXP1` format below. Each evaluation of a source regular-expression literal/constructor emits operation 192 to allocate a fresh instance with `lastIndex = 0`. The program can be shared immutably; instances retain separate identity and state.

## RegExp program

All multibyte fields are little endian. Header: four bytes `RXP1`, `u8 flags`, `u8 captureCount`, `u16 startInstruction`, `u16 instructionCount`, `u16 classCount`, `u16 sourceByteLength`, then UTF-8 source bytes. Flags are global=1, ignoreCase=2, multiline=4, dotAll=8 and sticky=16.

Each instruction occupies eight bytes: opcode, reserved zero byte, and three `u16` operands. Character classes follow, each as a `u16` range count and sorted, disjoint inclusive `(u16 start, u16 end)` pairs. The build-only parser lowers case folding and source syntax into this program. The MCU validates and matches the program; it does not parse pattern source.

Limits are 256 instructions, eight capture groups, 4,096 character ranges and 4,096 source bytes. Matching uses UTF-16 code-unit positions, a bounded transition budget, and cancellation/watchdog checks at intervals of at most 256 transitions. Capture materialization still follows the runtime's well-formed-string restriction. Unsupported source syntax is a build error.

## Value operations

| Selector | Arguments | Operation |
| --- | --- | --- |
| 134 | value | Explicit BigInt conversion |
| 135 / 136 | bit count, BigInt | `BigInt.asIntN` / `BigInt.asUintN` |
| 137 | BigInt, radix | BigInt string formatting |
| 138 | BigInt | BigInt receiver validation / `valueOf` |
| 139 | value, step | Dynamic ToNumeric and increment/decrement; step is 0, 1 or -1. |
| 192 | compiled template | Fresh RegExp instance |
| 193 / 194 | RegExp, input | `test` / `exec` |
| 195 | RegExp, key | Read supported RegExp property |
| 196 | RegExp, value | Set `lastIndex` |

The existing arithmetic/comparison opcodes preserve exact BigInt semantics through the shared interpreter/native helpers. Native scalar guards never treat a BigInt or RegExp template as a Number or fixed-width primitive. Existing instruction charges and fatal resource-limit behavior remain unchanged.

## Native dependency selection

The verified package description exposes `languageFeatures` for constant-backed dependencies and `valueOperations` for reachable operations. Firmware selects `bigint` and `regexp` independently. Selector 139 separately selects `numeric-updates`; scalar numeric updates do not enable either engine or loose equality/coercion. Shared scalar numeric-string parsing remains available to each selected consumer. A program that uses neither includes neither implementation. AOT identity hashing includes each new constant's complete canonical contents. Thread-owned copies use owned bytes rather than sharing owner-local reference-counted values.

See [BigInt](../bigint-guide.md), [collections and control flow](../collections-guide.md), and [regular expressions](../regexp-guide.md) for source APIs and current restrictions.

## Device validation

On 2026-12-05, the native AOT conformance firmware passed 43 checks on an ES3C28P at 240 MHz through COM46. Checks covered labelled exits/finalizers, awaited built-in iteration, exact BigInt arithmetic and mixed native comparisons, scalar conversions, RegExp captures/flags/cursors, and repeated matching. The test app used 940,256 application bytes, no external assets, and omitted GUI, networking, filesystem, audio and peripheral drivers. This is a combined feature-conformance workload, not a matched speed or size comparison against an older application. Music firmware was restored afterward, Ready and not faulted, and the serial port was released.

Four ordinary compiler fixtures (numeric loop, object identity, class and iteration) remained byte-for-byte identical to the stored pre-feature compiler baseline. Fully typed native primitive comparisons keep their existing lowering. BigInt and RegExp remain separately selected firmware capabilities; dynamic numeric increment without BigInt does not select the BigInt engine.
