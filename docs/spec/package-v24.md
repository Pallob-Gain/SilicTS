# UVM24: native numeric values

UVM24 uses magic `UVMO` and numeric version/minimum runtime version 24. It retains
the UVM23 section layout and introduces a constant tag and one instruction.
Programs that do not use native numeric values retain their earlier required
package version. Older packages remain loadable.

## Numeric kinds

| ID | Kind | Stored bits |
| --- | --- | --- |
| 1 | `u8` | 8 |
| 2 | `i8` | 8 |
| 3 | `u16` | 16 |
| 4 | `i16` | 16 |
| 5 | `u32` | 32 |
| 6 | `i32` | 32 |
| 7 | `u64` | 64 |
| 8 | `i64` | 64 |
| 9 | `f32` | 32 |
| 10 | `f64` | 64 |

`usize` and `isize` resolve to the appropriate signed/unsigned kind during
compilation. Their width must not depend on the interpreter host. All integer
payloads hold the low-width bit pattern, including negative signed integers;
floating payloads use IEEE bits. Unused high bits must be zero.

Constant tag **5** is followed by a kind byte and eight little-endian payload
bytes. It is legal only in UVM24 or later. Unknown kinds and noncanonical payloads
are invalid. Constant storage does not convert the payload through binary64.

## Primitive instruction

Opcode **60** uses the existing eight-byte instruction layout:

- `a`: destination register.
- `b`: left/input register.
- `c` low byte: numeric kind.
- `c` next byte: operation.
- `c` high 16 bits: right register for binary operations; zero for unary operations.

| Operation | Meaning |
| --- | --- |
| 0 | Checked conversion |
| 1–5 | Add, subtract, multiply, divide, remainder |
| 6 | Negate |
| 7–9 | Bitwise AND, OR, XOR |
| 10–11 | Left shift, right shift |
| 12–14 | Equal, less than, less than or equal |
| 15 | Bitwise NOT |

Comparison results are Boolean; other results retain the numeric kind. Arithmetic
operands must have the declared kind. Bitwise/shift operations require an integer
kind. Validation checks kind/operation, version, operand register bounds, reserved
fields, initialization and normal control-flow safety.

Arithmetic and conversion behavior is specified in the [numeric types guide](../numeric-types.md):
wrapping integer arithmetic, checked integer conversions, truncating signed
division, explicit zero-divisor errors, masked shifts and per-operation f32
rounding. Fatal numeric traps retain the existing cleanup and exception policy.

Managed containers, captures and async frames store native scalars by value.
Thread transfers copy the kind and bits. Exact primitive boundaries were introduced
in AOT ABI v4; current native objects use [AOT ABI v5](aot-abi-v5.md). External
C-library ABI versions are independent: ABI1 remains binary64-only for numeric
arguments, while [ABI2](native-library-abi-v2.md) preserves primitive kinds and bits.
