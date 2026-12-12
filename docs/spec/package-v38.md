# UVM38 register representations (experimental)

Use `node tools/silicts.mjs build examples/buffer/main.ts --package-version 38 -o out/buffer-typed.uvm` to opt in. The compiler API accepts `{ packageVersion: 38 }`. Omit the option for normal feature-based version selection or pass `37` to force the previous format.

This first part of [S1b](../plans/roadmap.md#63-s1b-uvm38-skeleton-panic-and-option-opcodes-verifier-checked-mode) verifies what each register can hold after a successful write. Instructions, failures, callbacks, suspension and native calls keep their existing semantics. The proof does **not** establish that every operand is valid for every use. No native guard is removed on the strength of these claims.

## Encoding

The 16-byte header uses magic `UVMc`, then two little-endian `u16` values of 38, then the existing length and CRC32 of the complete body. The [UVM37](package-v37.md) body is followed immediately after its audio section by this mandatory little-endian suffix.

| Field | Encoding | Constraint |
| --- | --- | --- |
| Features | `u32` | Exactly 1, the `TYPED` bit |
| Function count | `u16` | Matches the code section, 1–4,096 |
| Register count per function | `u16` | Matches that function's physical register count, 1–256 |
| Representations per function | `u16[register count]` | One ID per slot in ascending order |

Repeat the last two fields for each function in code order. The suffix adds six bytes plus two bytes per function and two per physical register. Its maximum is 2,105,350 bytes, subject to the existing package limit. Omitted fields, extra bytes, out-of-range IDs, count mismatches and unrecognized feature bits invalidate the package.

| ID | Representation |
| --- | --- |
| 0 | `Dyn`, an opaque runtime value |
| 1–5 | `Number`, `Bool`, `String`, `Null`, `Undefined` |
| 6–15 | `u8`, `i8`, `u16`, `i16`, `u32`, `i32`, `u64`, `i64`, `f32`, `f64` |

Primitive IDs equal their UVM24 kind plus five. `Number` and `f64` remain distinct. `Dyn` describes an internal storage boundary and grants no permission to use `any` or `unknown` in source.

## Verification

The [compiler](../../compiler/types.mjs) derives representations on virtual registers and allows disjoint live ranges to share a slot only if both the existing allocator constraints and the representation match. It recomputes the table on the final physical code.

When the evaluated arguments already occupy the last contiguous registers in order, the compiler passes that window directly to the call. The result gets a fresh register. Other argument orders still use copies, and canonical property helpers keep their exact instruction sequences. The compiler skips a trailing implicit return only after an unconditional return or throw, when there are no exception handlers and no branch into the epilogue. Both changes apply only to version 38.

The [host verifier](../../runtime/src/typed/verify.rs) derives the same facts from the decoded instructions and constants, independently of the supplied table. It runs after opcode, operand, handler and definite-assignment checks. A slot has one fact across **all** writes, including unreachable instructions. Different facts merge to `Dyn`. An unseeded cycle or unused slot becomes `Dyn`. Changes propagate through moves and arithmetic until stable. Each slot can change at most twice. A differing claim, even `Dyn` substituted for an exact result, is rejected.

| Source of a write | Fact for a successful result |
| --- | --- |
| Parameters including captures and receivers, catch slots, both generator resume destinations | `Dyn` |
| `CONST` | Exact listed scalar representation, otherwise `Dyn` |
| `MOVE` | Source fact |
| `ADD`, `SUB`, `MUL`, `DIV`, `MOD`, `NEG` | `Number` for ordinary numeric inputs. Two strings with `ADD` give `String`. All other cases give `Dyn`. |
| `PRIMITIVE` | `Bool` for comparison operations 12–14, otherwise the selected primitive |
| `EQ`, `LT`, `LE`, `NOT`, `GPIO_READ`, `IS_ERROR` | `Bool` |
| `TEXT`, `ERROR_NAME`, `ERROR_MESSAGE`, `BUFFER_TEXT` | `String` |
| `BUFFER_GET`, `BUFFER_LENGTH`, `DATE_NOW`, `MONOTONIC_US`, `DATE_PARSE`, `DATE_UTC` | `Number` |
| Remaining writers, including state and heap reads, function and native calls, and `AWAIT` | `Dyn` |

## Execution and scope

- The desktop interpreter checks computed writes against their representation by default. A mismatch reports the function, program counter, slot, expected type and observed type. `run --unchecked-types` skips these repeat checks for profiling. Load-time verification still runs.
- The host builder verifies the entire package before deriving an [SFXI fixed image](aot-abi-v5.md). It strips the complete suffix along with instructions and exception records. Firmware retains no table, per-register checks or proof engine. AOT ABI v8 and fixed descriptor v2 are unchanged.
- ESP-IDF VM builds consume the bounded suffix and validate its shape and IDs. They discard the claims and execute the original checked operations. They do not link the host proof engine.
- Opcodes 65–70 and 81–84 are reserved for the remaining S1b work. Opcodes 71–80 and 88, including `CAST_CLASS` (71) and its proof, belong to S2a. None is accepted by this initial implementation. Typed call signatures, tag sets, explicit boxing and unboxing, panic and Option semantics, poll verification and guard-free typed native lowering remain pending.

Targeted tests live in [typed-registers.test.mjs](../../tests/typed-registers.test.mjs), [verify_tests.rs](../../runtime/src/typed/verify_tests.rs) and [tests_fixed_aot.rs](../../runtime/src/tests_fixed_aot.rs).
