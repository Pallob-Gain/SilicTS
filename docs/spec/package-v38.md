# UVM38 register representations and checked operations

Run `node tools/silicts.mjs build examples/buffer/main.ts -o out/buffer.uvm`. The CLI produces UVM38 for both GUI and headless applications. The optional `--package-version 38` pins that format. Rebuild earlier packages from source.

When calling the low-level compiler functions directly, pass `{ packageVersion: 38 }` for identical output. Without that option these functions still select a format by feature for internal fixtures. Earlier package formats have no compatibility guarantee.

This part of [S1b](../plans/roadmap.md#63-s1b-uvm38-skeleton-panic-and-option-opcodes-verifier-checked-mode) verifies what each register can hold after a successful write and adds explicit checks for non-null assertions, indexing and array resizing. Register representations can prove an unwrap safe or certain to fail. They cannot prove that every operand is valid for every use.

## Encoding

The 16-byte header uses magic `UVMc`, then two little-endian `u16` values of 38, then the existing length and CRC32 of the complete body. The [UVM37](package-v37.md) body is followed immediately after its audio section by this mandatory little-endian suffix.

| Field | Encoding | Constraint |
| --- | --- | --- |
| Features | `u32` | Exactly `0x101` (`TYPED` and `CONTRACTS`) |
| Function count | `u16` | Matches the code section, 1–4,096 |
| Register count per function | `u16` | Matches that function's physical register count, 1–256 |
| Representations per function | `u16[register count]` | One ID per slot in ascending order |

Repeat the last two fields for each function in code order. Then append one signature per function in that same order.

| Signature field | Encoding | Constraint |
| --- | --- | --- |
| Arity | `u8` | Matches the callable table, otherwise zero |
| Flags | `u8` | Bit 0 async, bit 1 generator, bit 2 potentially fallible (always set). No other bits. |
| Return value | `u16` | Representation on successful direct return |
| Input values | `u16[arity]` | One representation per argument in calling order |

Rebuild earlier experimental UVM38 packages that carried feature word 1. Versions through 37 keep their own encoding. The suffix adds six bytes plus six per function, two per physical register and two per input. Omitted fields, extra bytes, out-of-range IDs, count mismatches and unrecognized feature bits invalidate the package.

| ID | Representation |
| --- | --- |
| 0 | `Dyn`, an opaque runtime value |
| 1–5 | `Number`, `Bool`, `String`, `Null`, `Undefined` |
| 6–15 | `u8`, `i8`, `u16`, `i16`, `u32`, `i32`, `u64`, `i64`, `f32`, `f64` |

Primitive IDs equal their UVM24 kind plus five. `Number` and `f64` remain distinct. `Dyn` describes an internal storage boundary and grants no permission to use `any` or `unknown` in source.

## Checked instructions

Instructions retain the eight-byte layout `opcode: u8, a: u8, b: u16, c: u32` in little-endian order. All operands below are register indices unless identified as a literal or an encoded register. Every new instruction and both new buffer selectors require version 38. Earlier versions retain their existing behavior.

| Opcode | Operation | Operands and effect |
| --- | --- | --- |
| 65 | `POLL` | All operands zero. Marks a checkpoint site. No register effects. |
| 66 | `PANIC` | `a` is the literal panic kind. Both `b` and `c` must be zero. Terminal, with no register reads or writes. |
| 67 | `UNWRAP` | Read `a` in place. Both `b` and `c` must be zero. Trap on null or undefined. Success leaves the value and its representation unchanged. |
| 68 | `TAG_TEST` | Write to `a` whether the actual tag of `b` belongs to the nonzero 16-bit mask in `c`. |
| 69 | `BOX` | Copy `b` into tagged slot `a`, discarding the static fact. Literal `c = 0`. No heap allocation. |
| 70 | `UNBOX` | Require the exact tag `c` (1–15) on `b`, then copy into `a`. A mismatch traps with `panic: typed violation`. No coercion. |
| 81 | `SEQ_GET` | Read sequence `b` at index `c` into `a`. Trap on an invalid or absent element. |
| 82 | `SEQ_SET` | Store value `c` at index `b` of array `a`. Reads all three registers and writes no result register. |
| 83 | `SEQ_AT` | Read sequence `b` at relative index `c` into `a`. Missing elements produce undefined. |
| 84 | `SEQ_OP` | With literal `c = 0`, write the length of `b` into `a`. Otherwise the requested length is in register `c - 1`. Truncate array `b` and write the resulting length into `a`. |

The verifier checks every register bound, including the third read of `SEQ_SET` and the optional length operand of `SEQ_OP`. Reachable reads must be definitely initialized. Binding functions cannot use `SEQ_SET`, the mutating form of `SEQ_OP` or `BUFFER_OP`. Bounds and presence checks depend on live values. An invalid operation is a fatal runtime trap and bypasses application `catch` and `finally`. The failure records the function and instruction PC for host source mapping. Disabling repeated register checks leaves these traps in place.

### Type tests and checkpoints

Mask bit N selects representation N. Bit 0 selects values outside the listed scalars. An opaque slot can hold a scalar too, so the compiler cannot infer that bit 0 matches a `Dyn` slot. Nullish checks use `0x30`. A strict `typeof x === 'number'` checks `0xffc2`, including every fixed-width primitive. This does not establish ordinary `Number`. Categories sharing bit 0 keep the usual `typeof` implementation.

The [compiler](../../compiler/polls.mjs) inserts a poll at every backward branch destination, including self-loops, and every handler entry earlier than its protected end. No ordinary forward path may exceed 256 non-poll instructions between sites. Disconnected blocks also count. Exception transfer settles the deferred charge. Branch targets, half-open handler ranges and source positions move together. The verifier independently checks the resulting control flow. A poll contributes one budget unit. Native code can batch charges and use additional sites for inlined work.

### Non-null assertions and required keys

`PANIC` accepts precisely three kinds.

| Kind | Message |
| --- | --- |
| 1 | `panic: unwrap of null or undefined` |
| 2 | `panic: reached unreachable code` |
| 3 | `panic: missing required key` |

A source `x!` checks the evaluated value once. Zero, false and the empty string are present. An optional chain can short-circuit before reaching an assertion. The AOT backend may eliminate a check when the independently verified register representation proves presence. See [typed native lowering](aot-abi-v9.md).

For direct member reads through an index signature excluding undefined, the compiler tests the lookup result against undefined and emits kind 3 on absence. Null remains a valid result if allowed by the signature. Declared fields, optional chains and index signatures permitting undefined retain their ordinary lookup semantics. The diagnostic contains no key text.

### Sequence semantics

- [Direct source accesses](../../compiler/sequence-at.mjs) use these instructions for known arrays, tuples and strings with numeric indices or canonical decimal index literals. The compiler evaluates the receiver and index before the right-hand side. Internal lookups, optional chains and array-building helpers keep their existing operations.
- Bracket reads require an integer in `[0, length)`. A stored undefined value is present. A hole or an out-of-range index traps. A write at exactly `length` appends to a mutable ordinary array, subject to the 65,536-element limit and storage quota. Writing past the end traps before mutation. Length changes require an integer between zero and the current length inclusive. The source checker can reject provably unsafe operations before emission.
- `.at(i)` truncates toward zero and adds the current length to a negative result. Omitted indices and NaN select zero. Out-of-range indices, infinities and holes return undefined. Array reads include frozen thread arrays, which remain read-only. Strings use UTF-16 code units and preserve the existing error for a result containing an unpaired surrogate.
- Bounds diagnostics include the index and current length. Invalid truncation reports the requested and current lengths. Both use the [shared fatal diagnostics](../../runtime/src/typed/panic.rs).

### Binary views

Typed arrays, packed arrays and Buffer retain opcode 54 (`BUFFER_OP`). The destination is `a`, the selector is `b`, and `c` encodes the consecutive argument window as `(count << 16) | first`. Selector 36 reads `[view, index]`. Selector 37 writes `[view, index, value]` and returns the assignment value. The loader requires the exact arity and an in-bounds window. Both selectors trap on an invalid element index. View lengths are fixed, so an index equal to the length also traps. Existing view conversion rules, selector 30 for `.at()` and legacy selectors 7 and 8 remain available.

## Verification

The [compiler](../../compiler/types.mjs) derives representations on virtual registers and allows disjoint live ranges to share a slot only if both the existing allocator constraints and the representation match. It recomputes the table on the final physical code.

When the evaluated arguments already occupy the last contiguous registers in order, the compiler passes that window directly to the call. The result gets a fresh register. Other argument orders still use copies, and canonical property helpers keep their exact instruction sequences. The compiler skips a trailing implicit return only after an unconditional return or throw, when there are no exception handlers and no branch into the epilogue. Both changes apply only to version 38.

The [host verifier](../../runtime/src/typed/verify.rs) derives the same facts from the decoded instructions and constants, independently of the supplied table. It runs after opcode, operand, handler and definite-assignment checks. A slot has one fact across **all** writes, including unreachable instructions. Different facts merge to `Dyn`. An unseeded cycle or unused slot becomes `Dyn`. Changes propagate through moves and arithmetic until stable. Each slot can change at most twice. A differing claim, even `Dyn` substituted for an exact result, is rejected.

| Source of a write | Fact for a successful result |
| --- | --- |
| Direct synchronous parameters and `CALL` results | Verified signature, widened on conflicting writes |
| Captures, receivers, catch slots, both generator resume destinations | `Dyn` |
| `TAG_TEST`, `BOX`, `UNBOX` | `Bool`, `Dyn`, exact requested representation respectively |
| `CONST` | Exact listed scalar representation, otherwise `Dyn` |
| `MOVE` | Source fact |
| `ADD`, `SUB`, `MUL`, `DIV`, `MOD`, `NEG` | `Number` for ordinary numeric inputs. Two strings with `ADD` give `String`. All other cases give `Dyn`. |
| `PRIMITIVE` | `Bool` for comparison operations 12–14, otherwise the selected primitive |
| `EQ`, `LT`, `LE`, `NOT`, `GPIO_READ`, `IS_ERROR` | `Bool` |
| `TEXT`, `ERROR_NAME`, `ERROR_MESSAGE`, `BUFFER_TEXT` | `String` |
| `BUFFER_GET`, `BUFFER_LENGTH`, `DATE_NOW`, `MONOTONIC_US`, `DATE_PARSE`, `DATE_UTC`, both forms of `SEQ_OP` | `Number` |
| `SEQ_GET`, `SEQ_AT`, `BUFFER_OP` including selectors 36 and 37 | `Dyn` |
| Remaining writers, including state and heap reads, indirect and native calls, and `AWAIT` | `Dyn` |

### Direct-call proof

Both implementations start with opaque inputs and results. Each of four simultaneous rounds derives register facts from the preceding signatures, merges every direct `CALL` argument by parameter position and merges all `RETURN` sources. Missing or conflicting evidence stays opaque. The final register table uses the fourth round. This bounds proof cost and prevents recursive code from supplying its own evidence. A longer call chain can stay conservative.

Startup, events, bindings, serial and GPIO callbacks, closures, functions taking a receiver or rest parameter, captured functions, async functions and generators keep opaque signatures. For [known class instances](../../compiler/direct-methods.mjs) the compiler can still choose a direct call. It follows construction through immutable aliases and conditional branches, walks the actual base chain and requires every possible target to select the same method declaration. Parameters with only a base annotation, writable callback fields, ambiguous overrides, interfering writes and decorated targets retain ordinary dispatch. Receiver evaluation precedes argument evaluation.

A function or method, including an async one, can start with in-place `UNBOX r, r, tag` checks on required, explicitly typed `number` and `boolean` parameters. The compiler selects parameters with scalar consumers whose incoming representation remains opaque after the four proof rounds. It skips known text concatenations and limits added checks to keep eligible scalar call trees within the 128-instruction budget. Each call counts separately. A back edge to the original first instruction skips the entry checks. The interpreter executes these as ordinary checks. An optimized native body can fuse an ordered, single-entry prefix with its initial loads when every inferred kind matches exactly. A mismatch runs only the failed assertion at its original PC, accounting for the prefix through that instruction. For async functions, these checks execute only on fresh entry. The parameter window follows captures and the receiver. Resume uses the verified continuation and saved frame. This local proof leaves the async signature opaque. Generators, rest parameters, destructured parameters, optional parameters and nonliteral defaults disable the required-argument prefix. Captured parameters cannot receive an entry check.

A simple parameter with a numeric or boolean literal default and the matching ordinary scalar type can use a separate check at its binding site. The compiler tests only for `undefined` with `TAG_TEST` (mask `0x20`). A missing argument or explicit `undefined` takes the constant branch. A supplied value goes through `UNBOX` at the original binding, so `0` and `false` survive and `null` cannot select the default. Both paths define the same destination. This preserves initializer order and keeps the raw argument out of the required-argument prefix.

### Scalar reads

A required field, accessor or indexed read can have an immediate in-place `UNBOX` when its declared type and consumer justify an exact scalar check. The compiler uses the field declaration or index signature. This applies inside async functions and to declared fields and accessors read through `this`. Member resolution and overrides are unchanged. An earlier read of a getter cannot establish the result of a later read. A bare optional field or `.at()` may return `undefined`. It never gets an unconditional required-read check. A poll needed to stay within 256 instructions goes before the pair. Both instructions map to the original read.

AOT fuses a private read and check only when its independent analysis selects the exact same native kind. The pair may share a protected region. A getter that throws follows its own exception edge. A jump or exception handler entering the check separately, different handlers or an intervening suspension prevent fusion. If the read succeeds but its result fails the check, the failure belongs to the `UNBOX` PC. The original getter or index operation runs once. For mixed results with no such contract, fixed code can evaluate up to four simple operations on the stored values. It can rejoin a managed terminal path or a loop when no subsequent native instruction can observe an outdated input or output before the next definition. A nonterminal join also requires writeback of potentially managed temporary results at the next effect. A loop-carried value cannot silently reuse stale numeric bits.

### Nullable scalar defaults

In synchronous UVM38 code, `object.field ?? 3` can use a declared nullable or optional number field. A boolean field can use a boolean literal, and `numbers.at(index) ?? 0` can use a plain number array. The declaration must establish the non-null type independently of earlier getter calls. The expression reads its source once.

```text
CALL or SEQ_AT  source, ...
TAG_TEST        missing, source, 48
JUMP_FALSE      missing, present
CONST           result, default
JUMP            done
present:
UNBOX           result, source, expectedTag
done:
```

Mask 48 includes only null and undefined. Zero and false take the present arm. The fixed emitter uses the [producer status](aot-abi-v8.md#scalar-transfers-for-fixed-uvm38-code) for a private, single-entry span. A different non-null type traps at the present arm's original `UNBOX` PC with the test and branch charged. Overlapping live values, incompatible register reuse, intervening polls, additional entries or handlers prevent fusion. Other defaults, including expressions with side effects, retain ordinary short-circuit evaluation. No new package section or instruction is required.

### Local optimizations

Two compiler optimizations run before the final table is written. Straight-line scalar functions can drop redundant copies when each input or temporary is assigned exactly once. At a loop call site, a known synchronous function with a single numeric addition, subtraction or multiplication can be substituted directly, with at most two such sites per callee. Arguments are evaluated once in order. No rest arguments, default parameters, captured values, live receivers or fixed-width arithmetic qualify for this substitution. The interpreter and AOT see the same resulting instructions and budgets.

## Execution and scope

- The desktop interpreter checks computed writes against their representation by default. A mismatch reports the function, program counter, slot, expected type and observed type. `run --unchecked-types` skips these repeat checks for profiling. Load-time verification still runs.
- The host builder verifies the entire package before deriving an [SFXI fixed image](aot-abi-v5.md). It strips the complete suffix along with instructions and exception records. Firmware retains no table, per-register checks or proof engine. The [ABI v9 typed registration](aot-abi-v9.md) binds the verified representations to the executable fingerprint. The stripped image keeps fixed descriptor v2. `--legacy-lowering` selects ABI v8 from the same verified input.
- ESP-IDF VM builds consume the bounded suffix and validate its shape and IDs. They discard the claims and execute the checked operations directly. They do not link the host proof engine.
- Opcodes 71–80 and 88, including `CAST_CLASS` (71) and its proof, remain reserved for S2a. The loader rejects these instructions. Broader branch-sensitive proofs, general typed heap access and removing remaining dynamic guards are later stages.

Targeted tests live in [typed-panic-aot.test.mjs](../../tests/typed-panic-aot.test.mjs), [unwrap-compiler.test.mjs](../../tests/unwrap-compiler.test.mjs), [typed-registers.test.mjs](../../tests/typed-registers.test.mjs), [verify_tests.rs](../../runtime/src/typed/verify_tests.rs) and [tests_fixed_aot.rs](../../runtime/src/tests_fixed_aot.rs).
