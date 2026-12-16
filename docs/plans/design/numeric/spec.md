<!-- SilicTS planning document. Project license not selected. -->

# SilicTS numeric types

**Status.** Normative specification for decision D8, written on 2026-12-15
for the N1 preview. Public UVM38 builds retain their existing numeric rules.
The binding source is the user's guideline in `../native-numeric-types.md`
("guideline" below, with its section number). The landing order is in `migration.md`.
Every choice on a point that the guideline leaves open is listed in `decisions.md`.
Revised on 2026-12-16 to make `f32` the strict TypeScript floating default.

**Language of this document.** *Must* marks a rule. A *warning* is a compile-time message
that does not stop a build by default. An *error* stops the build. *Fatal* is a run-time
trap with the source position, which application `catch` and `finally` do not see.
*(est.)* marks an estimate. *(k)* marks a statement about another language or tool made
from knowledge and not checked online; every other external statement was checked against
a source in [Appendix C](#appendix-c-sources). SilicTS code is cited as `file:line` in
the tree of 2026-12-15.

Each topic starts with a table: what the guideline requires, what C++ does and its
pitfall, what SilicTS does today, the rule, and the reason. The exact rules follow.

**Choosing precision in strict TypeScript.** A floating expression with no other precision
information defaults to `f32`. Declare `f64` where the additional precision matters.
Integer arithmetic keeps its own rules. JavaScript keeps ECMAScript binary64 arithmetic
([section 19](#19-plain-javascript-files)). SDK and native signatures, typed JSON, arrays and data
views keep the widths specified by their declarations or formats.

## Contents

1. [Types](#1-types)
2. [Literals and constant expressions](#2-literals-and-constant-expressions)
3. [Inference](#3-inference)
4. [Promotions and usual arithmetic conversions](#4-promotions-and-usual-arithmetic-conversions)
5. [Implicit conversions](#5-implicit-conversions)
6. [Explicit conversions](#6-explicit-conversions)
7. [Integer arithmetic](#7-integer-arithmetic)
8. [Comparison, equality, keys and switch](#8-comparison-equality-keys-and-switch)
9. [Floating point](#9-floating-point)
10. [Math](#10-math)
11. [Warnings](#11-warnings)
12. [Safety analysis](#12-safety-analysis)
13. [Text](#13-text)
14. [JSON](#14-json)
15. [Dates, clocks and timers](#15-dates-clocks-and-timers)
16. [Lengths, indexes and iteration](#16-lengths-indexes-and-iteration)
17. [Typed arrays, DataView, Buffer and PackedArray](#17-typed-arrays-dataview-buffer-and-packedarray)
18. [BigInt](#18-bigint)
19. [Plain JavaScript files](#19-plain-javascript-files)
20. [Threads](#20-threads)
21. [Native bindings](#21-native-bindings)
22. [Debug output](#22-debug-output)
23. [What each component must guarantee](#23-what-each-component-must-guarantee)
24. [Worked example: the loop of guideline 7](#24-worked-example-the-loop-of-guideline-7)
25. [Errors](#25-errors)

Appendices: [A. Reference algorithms](#appendix-a-reference-algorithms),
[B. Lead decisions changed or refined](#appendix-b-lead-decisions-changed-or-refined),
[C. Sources](#appendix-c-sources).

## Notation

- A **kind** is one of `i8 u8 i16 u16 i32 u32 i64 u64 f32 f64`. `bits(K)` is its width,
  `range(K)` its set of integers, `MIN(K)` and `MAX(K)` the ends of that set.
- `wrap(v, K)` is the one integer in `range(K)` that is congruent to the integer `v`
  modulo `2^bits(K)`.
- `clamp(v, K)` is `v` limited to `MIN(K)..MAX(K)`.
- `trunc0(x)` is the finite real `x` without its fraction (toward zero).
- `round32(x)` and `round64(x)` are the binary32 and binary64 values nearest to the exact
  real `x`, ties to even, with the IEEE 754 overflow rule (values that are too large
  become an infinity) and with subnormal results kept. Each is **one** rounding of the
  exact value.
- A **value position** is a place where a value is stored in, or passed to, a destination
  with a known type ([5.2](#52-where-implicit-conversions-apply)).
- A **constant** is an untyped constant as defined in
  [section 2](#2-literals-and-constant-expressions). Every other numeric expression is
  **typed**: it has exactly one kind.

## 1. Types

| | |
|---|---|
| Guideline | 1: ten machine types plus `usize`, `isize`, `int`, `uint`, global without imports; no hidden `number`. |
| C++ | `char`, `short`, `int` and `long` have implementation-defined widths; `<cstdint>` adds fixed ones ([basic.fundamental]). Pitfall: `long` is 32 bits on one target and 64 on another. |
| Today | The ten kinds and `usize`/`isize` exist (`sdk/primitives.d.ts:4-29`), next to `number` (binary64), which is the default everywhere. `int` and `uint` do not exist. |
| Rule | The table below. `number` in TypeScript source is error 98017. |
| Reason | With fixed widths one program has one meaning on every target. Only `usize` and `isize` follow the target. |

| Name | Kind | Range or format | C++ |
|---|---|---|---|
| `i8`, `i16`, `i32`, `i64` | the same | two's complement, `-2^(N-1) .. 2^(N-1)-1` | `int8_t` to `int64_t` |
| `u8`, `u16`, `u32`, `u64` | the same | `0 .. 2^N-1` | `uint8_t` to `uint64_t` |
| `int` | `i32` | alias, the same type in every respect | `int` |
| `uint` | `u32` | alias, the same type in every respect | `unsigned` |
| `usize`, `isize` | `u32`, `i32` on a 32-bit target; `u64`, `i64` on a 64-bit target | pointer width | `size_t`, `ptrdiff_t` |
| `f32` | the same | IEEE 754 binary32 | `float` |
| `f64` | the same | IEEE 754 binary64 | `double` |

1. The target is the **compiled target**: 32 bits for every board, also when the package
   runs in the simulator; 64 bits for the desktop target. This is today's rule
   (`nameKind` in `compiler/primitives.mjs`).
2. `int[]` and `i32[]` are one type. Tools show the name that the source used, and `int`
   for an inferred `i32`.
3. `usize` and `isize` are **distinct storage types** on every target: `usize[]` is not
   `u32[]`, even where both hold 32 bits. Otherwise a program could compile for a board
   and be rejected for the desktop. Their values convert freely
   ([section 5](#5-implicit-conversions)).
4. `number` is error 98017 as a type in TypeScript source and declaration files, including
   `T extends number` and `Record<number, V>`. The message offers replacements by purpose:
   `int` for counts and indexes, `f32` or `f64` for measurements, an exact width for
   hardware and protocols, `NativeNumeric` for a generic constraint. An index signature is
   written `[index: int]: T`.
5. `NativeNumeric` is the union of the twelve storage types and is only a constraint.
6. `typeof x` is `'number'` for every kind. In a union it selects the numeric member.
7. `boolean`, `string`, `bigint`, `null` and `undefined` never convert implicitly to a
   numeric type. C++ converts `bool` to `int`; TypeScript rejects that, and SilicTS keeps
   the TypeScript rule.
8. **Enums.** The underlying type of a numeric enum is the first of `i32`, `u32`, `i64`,
   `u64` that holds every constant member, or `f32` if a member has a fraction. A computed
   member converts to the underlying type. An enum value takes part in arithmetic with its
   underlying type.
9. **Numeric literal types** (`1 | 2 | 4`) have an underlying type by the same rule. The
   set of literals is also a proven range ([section 12](#12-safety-analysis)). TypeScript's
   own membership errors stay.
10. The checker reads enum members and literal types **from the source text**, like literals
    ([2.1](#21-what-is-a-constant)). TypeScript stores both as binary64: it reports
    9007199254740992 for `type A = 9007199254740993` and 3.5 for an enum member `7 / 2`
    (measured). Editors show the checker's value.
11. A union may contain at most one numeric type: `u8 | undefined` is allowed, `u8 | f32`
    is error 98021. Outside [generic code](#55-generic-code), generated code must never have
    to ask at run time which numeric type a value has.

## 2. Literals and constant expressions

| | |
|---|---|
| Guideline | 2 (literal analysis, contextual typing), 4, and 6 (exact 64-bit values). |
| C++ | [lex.icon]: a decimal literal takes the first of `int`, `long`, `long long` that holds it; hex, octal and binary also try the unsigned type of each width; none fits: ill-formed. Pitfalls: `0.1` is a `double` and turns `float` code into double arithmetic; `1000000 * 10000` overflows `int`. |
| Today | Literals are `number`. In a native typed context an integer literal is read from its source text without loss (`docs/numeric-types.md`). A literal that does not fit is an error. |
| Rule | Literals, and expressions made only of constants, are **untyped constants** with an exact value. They take a default type only when nothing else decides. |
| Reason | TypeScript has no literal suffixes. Exact constants remove the well-known overflow in `30 * 24 * 60 * 60 * 1000` at no run-time cost. The Go specification treats constants in this way. |

### 2.1 What is a constant

A constant is one of:

1. a numeric literal, read from its source text (`getText()`, not TypeScript's normalized
   text), including digit separators;
2. `NaN`, `Infinity` and the `Math` constants (`Math.PI`, …), each a floating constant
   with its binary64 value;
3. a reference to an **unannotated** `const` variable, or to a numeric enum member, whose
   initializer is a constant, also through imports;
4. `+c`, `-c`, `~c`, `(c)`;
5. `c1 op c2` for `+ - * / % << >> >>> & | ^`; `c1 ** c2` for an integer `c1` and a
   non-negative integer `c2`; and `c ? c1 : c2` with a constant condition.

A call is never a constant: `u8(3)` and `Math.floor(2.5)` are typed values. An annotated
`const X: u8 = 5` is a typed value whose proven range is `5..5`.

### 2.2 Families and default types

Every constant has an exact value and one of three families.

| Family | Comes from | Default type |
|---|---|---|
| decimal | a literal without `.`, exponent or radix prefix | the first of `i32`, `i64` that holds the value |
| bits | a `0x`, `0b` or `0o` literal | the first of `i32`, `u32`, `i64`, `u64` that holds the value |
| floating | a literal with `.` or an exponent, `NaN`, `Infinity`, `Math` constants | `f32` |

`1e3` and `2.0` are floating. A `-` directly before a literal belongs to it, so
`-2147483648` is an `i32`. If no type in the row holds the value, the constant has **no
default type**; using it where a default type is needed is error 98018 ("annotate with
`u64` or `f64`, or write a BigInt literal").

### 2.3 Operations on constants

1. `+ - * / %` and unary `-` on integer constants are exact; the result never wraps. `/`
   truncates toward zero, `%` takes the sign of the dividend, and a zero divisor is error
   98025. The result has the family *bits* if an operand has it, otherwise *decimal*. A
   magnitude above `2^256` is error 98018. This also holds where C++ would use an unsigned
   type: `0xFFFFFFFF + 1` is 4294967296 and `-0x80000000` is -2147483648, where C++ defines
   0 and 2147483648. That is a deliberate difference ([B2](#appendix-b-lead-decisions-changed-or-refined)).
2. `~ << >> >>> & | ^` work in the operands' default types with the rules of
   [section 7](#7-integer-arithmetic), and the result takes its family by the same rule.
   So `1 << 31` is `-2147483648` and `~0x80000000` is `0x7FFFFFFF`, as in C++20.
3. An integer constant raised to a non-negative integer constant with `**` is exact and
   takes its family by the same rule. Other powers follow [4.3](#43-operators-outside-the-table).
4. If an operand of `+ - * / %` is a floating constant, an integer constant becomes
   `round64` of its value and each operation is one correctly rounded binary64 operation.
   Constant evaluation is independent of the destination. Keep an unsuffixed literal's
   source digits and fold each all-constant subtree before applying [2.4](#24-constant-to-destination).
   For example, `16777216.0 + 1.0 - 16777216.0` folds to 1 before a store to `f32`.
5. An integer constant division with a remainder (`1 / 3`, `10 / 4`) gives warning 98114.

### 2.4 Constant to destination

| Constant | Destination `K` | Result | Warning |
|---|---|---|---|
| integer, inside `range(K)` | integer | exact | none |
| integer, outside | integer | `wrap(v, K)` | 98102 with the value: `let b: u8 = 300` stores 44. None if [12.5](#125-the-ring-rule) covers the expression: `const READY: u32 = 1 << 31`, `0xFF << 24`, `~0` |
| integer | `f32`, `f64` | one rounding of the exact value | 98108 if inexact, with the stored value |
| floating, integral, in range (`2.0`) | integer | exact | none |
| floating, any other | integer | the float-to-integer rule of [5.1](#51-results) | 98106 with the value: `let n: int = 3.7` stores 3 |
| floating, one literal | `f32` | `round32` of the decimal text | 98110, only if it becomes an infinity or 0 |
| floating, computed | `f32` | `round32` of the binary64 value | the same |
| floating | `f64` | `round64` of the literal text or the computed binary64 value | none |

### 2.5 Constant next to a typed operand

1. An integer constant takes its default type, and the table of
   [section 4](#4-promotions-and-usual-arithmetic-conversions) applies. So `u8Value + 1`
   is `i32`, `u32Value + 1` is `u32`, and `i32Value + 3000000000` is `i64`, exactly as in
   C++. A constant without a default type takes the promoted type of the other operand if
   that type holds it; otherwise it is error 98018.
2. A **floating constant next to an `f32` operand takes `f32`**, rounded once from its
   text. `gain * 0.1` is one `mul.s`. The rule also applies to comparisons, to the arms of
   `?:`, `??`, `||` and `&&`, and to `Math.min` and `Math.max`. Powers follow [4.3](#43-operators-outside-the-table). An annotated
   `const K: f64 = 0.1` is typed and does not adapt.
3. Next to an `f64`, a floating constant is `f64`.
4. With an **integer** operand, including `i64` or `u64`, a floating constant takes
   the **floating default**. Choose `f32` unless an explicit `f64` destination supplies the
   precision of this otherwise untyped floating expression
   ([5.2](#52-where-implicit-conversions-apply)). An integer's width never selects `f64`.
   When arithmetic converts an integer to a float, apply 98108 or 98123 if exactness
   is unproven. Comparisons preserve the integer ([8.1](#81-ordering)).
5. If **all arms** of `?:`, `??`, `||` or `&&` are constants and the expression has a numeric
   destination, each arm converts directly to the destination by
   [2.4](#24-constant-to-destination). `const open: f32 = blink ? 0.12 : 1` stores
   `f32(0.12)` or `f32(1)` without a double step and without a warning.

Rule 4 applies through arithmetic operators, parentheses, conditional arms and `Math`
functions that preserve or select a floating kind. Other call arguments, indexes and
explicit conversions start a new expression. A typed `f64` operand selects `f64` even at
an `f32` destination. An explicit `f64` destination also selects double precision for
real Math calls and powers before evaluating them. Ordinary arithmetic on typed `f32`
operands keeps its width. Storing an existing `f32` value in `f64` widens that value.

```ts
function scale(ticks: i64, gain: f32) {
    const a = ticks * 0.5               // f32, 98108 for unproven i64 precision
    const b: f64 = ticks * 0.5          // f64, 98108 still applies outside the exact range
    const c: f64 = gain * 0.5           // f32 multiplication, then exact widening
    const d = gain * f64(0.5)           // f64 multiplication
    const e: f64 = ticks / 2            // integer division, then conversion to f64
}
```

For two large timestamps, subtract them as integers before converting their difference.
This preserves low bits that converting each timestamp separately could lose.

*Reason for rules 2, 4 and 5.* C++ needs the suffix `0.1f`, which TypeScript does not have, so
the operand or the destination must supply it. This is the contextual typing that guideline 2
asks for, and it avoids binary64 work that nobody requested. Go converts an untyped constant to
the type of the other operand, and Swift infers a literal from it (k). GCC and Clang have
`-Wdouble-promotion` because of the cost on CPUs with single-precision hardware. In Espressif
Clang's output, `f * 0.1` is one instruction in `f32` and three library calls through double;
`x + 14.5` with an `int` `x` is two instructions and three library calls
(`out/numeric/final/top.s`).

## 3. Inference

| | |
|---|---|
| Guideline | 2: contextual typing, literal, assignment and range analysis; an annotation only where the type is genuinely ambiguous. |
| C++ | `auto` takes the type of the initializer and ignores later writes. Pitfalls: `auto x = 0; x = big;` narrows; `auto sum = bytes[0]` is an 8-bit sum. |
| Today | Every unannotated number is binary64. 98016 is reported when one binding receives whole and fractional values (`compiler/numeric-inference.mjs`). |
| Rule | Context first, then the type of the initializer. For a constant initializer, the first type of the ladder `i32`, `u32`, `i64`, `u64` that fits all writes. |
| Reason | `let count = 0` must be `int`, and must still be right when the program later stores an `i64` in it. |

### 3.1 Order of rules

For a variable, class field, parameter, array element or type argument without its own
annotation, the first matching rule decides.

1. **Context.** A contextual type gives the type: a callback parameter, an element of an
   annotated array, a property of an annotated object, a type argument that is already
   fixed.
2. **Typed initializer.** The type of the initializer without promotion, as C++ `auto`:
   `let x = bytes[i]` is `u8`. Later writes convert to it.
3. **Constant initializer of a `const`.** The binding stays an untyped constant.
4. **Constant initializer of a `let`, a `var` or a class field.**
   [Assignment analysis](#32-assignment-analysis).
5. **`let x;` without an initializer.** Assignment analysis over the writes alone. A mix
   of integer and floating writes needs an annotation (98016).
6. **Parameter default** (`function f(n = 0)`). The default type of the constant. Calls do
   not change it; arguments convert to it. But if a write in the function or an argument of a
   direct call **in the same file** would be a reason for 98016 in
   [3.3](#33-when-98016-is-reported), 98016 asks for an annotation. Otherwise one missing
   `: f32` would drop the fraction at every call.
7. **Array literal without context.** The [common type](#44-common-type) of the elements;
   if all are integer constants, the first ladder type that holds them all. `[1, 2.5]` is
   `f32[]`. Later stores convert and do not change the element type. A property of an
   object literal has the type of its value, or the default type of a constant.
8. **Return type without annotation.** The common type of all returned expressions. A
   function that returns only constants has the common type of their default types.
9. **Type arguments.** A container position fixes the type if there is one
   (`add(list: T[], value: T)` takes `T` from `list`). Otherwise it is the common type of
   the by-value arguments, with constants in their default type. So `state(0)` is
   `State<int>`. If **only constants** fix a type parameter, and it is also the result type of
   a function argument, the assignment analysis decides: the constant is the initializer, the
   callback parameters of that type stand for the binding, and the callback results are the
   writes. So `words.reduce((sum, w) => sum + w, 0)` is `u32` for a `u32[]`, exactly like the
   loop `let sum = 0; sum += w`. For an `f32[]`, `0` gives 98016 and `0.0` gives `f32`.

An annotation is required in exactly these cases: 98016
([3.3](#33-when-98016-is-reported)), 98018 (a constant without a default type), and, as
today, an empty array or an empty `Map` or `Set` without context.

### 3.2 Assignment analysis

Input: a binding `x` with a constant initializer, and the writes to it: assignments, compound
assignments, `++`, `--` and destructuring targets, also in closures and methods. For a class
field, the writes to that declared field **in the file that declares it**. A write from another
file converts to the field's type, and warns if that can lose something. So the type of every
binding follows from one file, and the editor, the compiler and every program that imports the
file agree on it.

1. The **ladder** is `i32 < u32 < i64 < u64`. For two kinds of the ladder, the C++ usual
   conversion is always the larger one.
2. A write is **self-referencing** if its value reads `x` along a path of arithmetic
   and bitwise operators, the left operand of shifts, unary operators, parentheses and arms
   of `?:`. `x++`, `x--` and `x op= e` are self-referencing. Its **leaves** are the largest
   operands on that path that do not read `x`. Shift counts and conditions are not leaves. A
   call, element access or explicit conversion ends the path: it has a type of its own, so it
   is a leaf even if `x` occurs inside it.
3. Collect:
   - `A`: the initializer, every constant written by a write that is not
     self-referencing, and `range(T)` of every typed integer value written by such a
     write;
   - `B`: the promoted type of every typed integer leaf, and the default type of every
     integer constant leaf;
   - `unsigned`: true if a self-referencing path goes through `>>>`, whose result is unsigned;
   - `bitwise`: true if `x`, also in parentheses or after a unary operator, is an operand of
     `& | ^ ~` or the left operand of a shift anywhere;
   - `wide`: true if a 64-bit typed value or leaf, or a constant that fits neither `i32` nor
     `u32`, was collected.

   A float that is **integral by form** (`Math.floor`, `ceil`, `round` or `trunc`, also after a
   unary minus or in the arms of `?:`) is an integer write that converts: it adds nothing to
   `A` or `B`, and 98107 marks it if its range is not proven.
4. The type of `x` is the first ladder type `T` for which all of these hold: every member of `A`
   lies in `range(T)`; `T >= b` for every `b` in `B`; `T` is unsigned if `unsigned` is true; and
   `T` has 32 bits if `bitwise` is true and `wide` is false. If there is none, 98016 asks for an
   annotation.
5. If `T` has the representation of a `usize` or `isize` that contributed to `A` or `B`,
   the binding takes that name.
6. The analysis runs for 32-bit and for 64-bit pointers. If the two results have different
   names, 98016 is reported on every target. So `let best = -1; best = sizes[i]` with `usize`
   elements does not compile for a board and fail for the desktop.

*Reason for `bitwise`.* The result of a bit operation depends on its width. The usual JavaScript
CRC-32 starts with `let crc = -1` and combines it with `u32` table values. Only `i64` holds -1 and
every `u32`, but in 64 bits `crc >>> 8` moves ones into the low word and the checksum is wrong.
Both `int` and `u32` give the right bits, so the type is genuinely ambiguous, and the message
offers both.

| Source | Type | Why |
|---|---|---|
| `let n = 0; n++; n = n + 2` | `int` | no larger leaf |
| `let last = 0; last = Date.now()` | `i64` | typed write |
| `let sum = 0; sum += words[i]` (`u32[]`) | `u32` | leaf `u32` |
| `let best = -1; best = words[i]` | `i64` | must hold -1 and every `u32` |
| `let b = 0; b = bytes[i]` | `int` | `int` holds every `u8` |
| `let w = 0; w = Math.floor(width * scale)` | `int` | integral by form; 98107 unless the range is proven |
| `let crc = 0xFFFFFFFF; crc = (crc >>> 1) ^ 0xEDB88320` | `u32` | family *bits*, `unsigned` |
| `let h = 0; h = (h * 31 + c) >>> 0` | `u32` | `unsigned`; the same values as in JavaScript |
| `let h = 0; h = (h * 31 + c) \| 0` | `int` | the same values as in JavaScript |
| `let crc = -1; crc = (crc >>> 8) ^ table[k]` (`u32[]`) | 98016 | `bitwise`, and no 32-bit type fits |
| `let h = 0x811C9DC5; h = Math.imul(h ^ b, 0x01000193)` | 98016 | the same: a `u32` start value and `int` results |

**Floating bindings.** If the initializer is a floating constant, the same paths and leaves
apply, and only typed **floating** leaves and values count:

- Choose `f64` if a typed `f64` reaches the binding.
- Otherwise choose `f32`, including when all writes are constants or integers.
  Both `let temperature = 25.5` and `let sum = 0.0` start with `f32` precision.

Bindings that depend on each other are solved together ([A.3](#a3-types-of-unannotated-bindings)).
All start *open*; an open operand gives way to the other operand; a binding only moves from open to
`f32` to `f64`; a binding that stays open becomes `f32`. So with `f32` samples `x`, the filter
`let y1 = 0.0; const y = 0.2 * x + 0.8 * y1; y1 = y` runs in `f32`, and so does
`let sum = 0.0; sum += samples[i]`.

*Earlier inference checks.* The original rules were written as code with a small evaluator
(`out/numeric/final/infer.mjs`). 35 goldens pass. 21 common checksum, hash and random-number
programs either give the values that Node prints (15) or ask for an annotation (6); none gives
another value. Without `bitwise` or without `unsigned`, some of them do.

### 3.3 When 98016 is reported

98016 is reported at the declaration if and only if rule 4, 5 or 6 of
[3.1](#31-order-of-rules), or the assignment analysis for a type argument in rule 9, applies and
one of these holds:

- the initializer (or some other write, for rule 5) is an integer, and some write or leaf has a
  floating type and is not integral by form, or is a constant with a fraction. Example:
  `let total = 0; total += price` with a float `price`. The message shows the conflicting write
  and offers `int`, `f32` and `f64`;
- no ladder type fits, or the two pointer widths disagree. Example: `let x = -1; x += u64Value`.

It is **not** reported for an integral floating constant (`x = 2.0`), for a fractional
initializer with later whole values, or for `flag ? 10 : 10.5`, which has the one common
type `f32` in the absence of an explicit destination. Today's checker reports the last case.

## 4. Promotions and usual arithmetic conversions

| | |
|---|---|
| Guideline | 3: follow C++; `u8 + i32` is `i32`, `i32 * f32` is `f32`, `u8 + u8` is `i32`. |
| C++ | [conv.prom], [expr.arith.conv]/1. Pitfalls: `int` with `unsigned` becomes `unsigned`; `long long` with `float` becomes `float`. |
| Today | Both operands must have the same native type (`compiler/sound.mjs:553-563`). |
| Rule | The C++ table, applied at compile time for the compiled target. |
| Reason | Guideline 3. The pitfalls get warnings (98105, 98108, 98115, 98123), not different results. |

### 4.1 Rules

For `+ - * / % & | ^`, the arms of `?:`, and every common type of two values:

1. If an operand is `f64`, the result is `f64`. Otherwise, if an operand is `f32`, the
   result is `f32`, whatever the other operand is.
2. Otherwise an operand with 8 or 16 bits is promoted to `i32`, which holds all its
   values.
3. If both operands then have the same type, that is the result.
4. With the same signedness, the result is the wider type.
5. With different signedness, the result is the unsigned type if it is at least as wide as
   the signed one. Otherwise it is the signed type, which is wider and holds every value
   of the unsigned one.
6. If two names have the same representation, the result is the pointer-width name when
   the other name has 32 bits, and the fixed name when it has 64 bits. This is the choice
   that does not depend on the target.

(C++ has a further rule, the unsigned counterpart of a signed type that is wider in rank
but not in range. It cannot occur with these widths.)

Both operands convert to the result type by [5.1](#51-results); the operation then runs in
that type.

### 4.2 Complete table

The result for every pair. The table is symmetric. `8/16` stands for `i8`, `u8`, `i16` and
`u16`, which behave alike.

| | `8/16` | `i32` | `u32` | `i64` | `u64` | `f32` | `f64` |
|---|---|---|---|---|---|---|---|
| **`8/16`** | `i32` | `i32` | `u32` (1) | `i64` | `u64` (1) | `f32` | `f64` |
| **`i32`** | `i32` | `i32` | `u32` (1) | `i64` | `u64` (1) | `f32` (2) | `f64` |
| **`u32`** | `u32` (1) | `u32` (1) | `u32` | `i64` | `u64` | `f32` (2) | `f64` |
| **`i64`** | `i64` | `i64` | `i64` | `i64` | `u64` (1) | `f32` (2) | `f64` (2) |
| **`u64`** | `u64` (1) | `u64` (1) | `u64` | `u64` (1) | `u64` | `f32` (2) | `f64` (2) |
| **`f32`** | `f32` | `f32` (2) | `f32` (2) | `f32` (2) | `f32` (2) | `f32` | `f64` (3) |
| **`f64`** | `f64` | `f64` | `f64` | `f64` (2) | `f64` (2) | `f64` (3) | `f64` |

1. A signed operand becomes unsigned: 98105, unless it is proven non-negative. (A `u8` or
   `u16` operand always is.) `&` never reports it, and `|` and `^` only if the result is wider
   than the promoted signed operand ([7.4](#74-bitwise-operators)).
2. The integer may be rounded: 98108 for a 64-bit and 98123 for a 32-bit integer, unless it is
   proven exact.
3. Software binary64 on the board: 98115 on targets without binary64 hardware.

`usize` and `isize`:

| With | `usize`, 32-bit | `usize`, 64-bit | `isize`, 32-bit | `isize`, 64-bit |
|---|---|---|---|---|
| `i8`, `u8`, `i16`, `u16`, `i32` | `usize` (1) | `usize` (1) | `isize` | `isize` |
| `u32` | `usize` | `usize` | `u32` (1) | `isize` |
| `i64` | `i64` | `usize` (1) | `i64` | `i64` |
| `u64` | `u64` | `u64` | `u64` (1) | `u64` (1) |
| `isize` | `usize` (1) | `usize` (1) | `isize` | `isize` |
| `usize` | `usize` | `usize` | `usize` (1) | `usize` (1) |
| `f32` | `f32` (2) | `f32` (2) | `f32` (2) | `f32` (2) |
| `f64` | `f64` | `f64` (2) | `f64` | `f64` (2) |

Only `usize` with `i64`, and `isize` with `u32`, give a result that depends on the target.
Editors use the project's target ([11.4](#114-configuration)).

*Verified.* The rules were written as code (`out/numeric/spec/conv/usual.mjs`,
[A.1](#a1-usual-arithmetic-conversions)) and expanded to 1,320 `static_assert` checks per
target: 12 x 12 names with `+ - * / % & | ^ ?: << >>`. Clang 20.1.8 for x86-64 (64-bit
`usize`) and Espressif Clang 20.1.1 for the ESP32-S3 (32-bit `usize`) accept all of them.

### 4.3 Operators outside the table

- **Shifts**: the result has the promoted left type. The count is any integer type
  ([7.3](#73-shifts)).
- **Comparisons** do not use the table
  ([section 8](#8-comparison-equality-keys-and-switch)).
- **Exponentiation** (`**`) follows [2.3](#23-operations-on-constants) for exact integer
  constant powers. Otherwise it follows `Math.pow`. A typed `f64` operand or an
  explicit `f64` destination gives `f64`. All other cases use `f32`. Convert each
  operand directly to the selected width, including a literal next to a typed `f32`.
- **`+` with a string** is concatenation ([section 13](#13-text)).

### 4.4 Common type

The common type of several values is their type if all are the same, without promotion:
`flag ? a : b` with two `u8` is a `u8` ([expr.cond]/5, 7.1). Otherwise it is the table
applied from left to right, typed values first and constants last.

## 5. Implicit conversions

| | |
|---|---|
| Guideline | 3 and 4: legal everywhere, the same in every context, a warning if potentially lossy, no run-time cost. 6: narrowing keeps the destination bits; float cases are deterministic. |
| C++ | [conv.integral]/3 is modular. [conv.fpint]/1 truncates and is **undefined** if the value does not fit. Warnings need `-Wconversion` and `-Wsign-conversion`, which are not in `-Wall`. Pitfall: the undefined float case gives different numbers on different CPUs. |
| Today | An assignment between different native types is an error. A `number` stored in a native type is checked at run time. |
| Rule | One conversion function for all contexts. It never fails. |
| Reason | Guideline 4: "legal", "without introducing runtime overhead". |

### 5.1 Results

For a source value `x` of kind `S` and a destination kind `D`:

| `S` to `D` | Result |
|---|---|
| same kind | `x`, same bits |
| integer to integer | `wrap(x, D)`: keep the low `bits(D)` bits, or extend by the sign of `S` |
| integer to `f32`, `f64` | `round32(x)`, `round64(x)` of the exact integer, one rounding |
| `f32` to `f64` | exact |
| `f64` to `f32` | `round32(x)`; a value that is too large becomes an infinity |
| float to integer, finite | `clamp(trunc0(x), D)` |
| float to integer, `+Infinity`, `-Infinity` | `MAX(D)`, `MIN(D)` |
| float to integer, NaN | 0 |

The float-to-integer conversion goes **directly** to `D`: storing `300.2` in a `u8` gives
255, not 44. `-0.5` and `-0.0` give 0. These are the results of Rust's `as` and of LLVM's
`llvm.fptosi.sat` and `llvm.fptoui.sat` (k).

Cost on the LX7 (Espressif Clang, `out/numeric/spec/loop/conv.s`, `out/numeric/final/bi.s`):
`i32` to `u8` takes two instructions, or none if the value is stored with `s8i`; `i64` to `i32`
none; `i32` to `f32` one (`float.s`). `f32` to `i32` takes one instruction (`trunc.s`) if the
value is proven not to be NaN, and otherwise three (`un.s`, a branch, `trunc.s`); `f32` to `u8`
adds `min` and `max`. `trunc.s`, `floor.s` and `ceil.s` already saturate: QEMU's Xtensa tests
expect 0x7FFFFFFF for a large value and `+Infinity`, 0x80000000 for a small value and
`-Infinity`, and 0x7FFFFFFF for NaN, so only NaN needs a test. `utrunc.s` gives a
two's-complement value for a negative input and needs a sign test as well. The board session must
confirm these inputs. LLVM's generic `fptosi.sat` does not use this and takes about 13
instructions; plain `fptosi` is undefined outside the range and must not be used.

### 5.2 Where implicit conversions apply

The destination can guide constants and otherwise untyped floating operations
([2.5](#25-constant-next-to-a-typed-operand)). Typed operations keep their own precision.
Convert the result to the destination by [5.1](#51-results) with the warnings of
[section 11](#11-warnings).

| Context | Destination type | Notes |
|---|---|---|
| Initializer, `=` | the binding's type | The value of an assignment expression is the stored value with the destination's type: with `y: u8`, `x = y = 300` gives `x` the value 44. C++ does this ([expr.assign]); JavaScript would give 300. |
| Argument, also for `...rest` | the parameter type | `f(...list)` converts each element, because the rest array is new. |
| `return` | the declared result; in an `async` function the `T` of `Promise<T>` | `yield` converts to the yield type. |
| Default parameter, destructuring default | the type of the parameter or binding | Evaluated only when used, as in TypeScript. |
| Class field, `this.f = v`, setter | the type of the field or setter parameter | |
| Property of an object literal | the property type from context | |
| Spread into a new array or object literal | the type from context, per element or field | The result is a new object, so this is a value copy. |
| Element of an array literal, `a[i] = v`, `push`, `unshift`, `splice`, `fill` | the element type | |
| `indexOf`, `lastIndexOf` and `includes` value | none | The value is compared, not converted ([8.2](#82-equality-and-switch)). |
| `Map` and `Set` methods | the key type `K`, the value type `V` | `m.get(300)` on a `Map<u8, V>` looks up 44, and warns. |
| `x op= e`, `++`, `--` | the type of `x` | [5.3](#53-compound-assignment) |
| Arms of `?:`, `??`, `\|\|`, `&&` | the common type ([4.4](#44-common-type)) | The result converts again if the whole expression has a destination. If all arms are constants, each converts directly to the destination ([2.5](#25-constant-next-to-a-typed-operand), rule 5). |
| `switch` and `case` | none | Values are compared ([8.2](#82-equality-and-switch)). |
| Generic call | `T` after inference | |
| Function literal in a typed position | its contextual result; its own parameter types | `const f: (v: int) => u8 = v => v + 1` converts the result to `u8`. `bytes.map((v: int) => v * 2)` converts each `u8` to the annotated `int` on entry. |
| Named function passed as an argument | parameters and result through an adapter | [5.4](#54-where-types-must-match-exactly) |
| `resolve(v)`, `Promise.resolve(v)` | `T` | |
| A value of type `T \| undefined` or `T \| null` | the numeric member of the destination | `undefined` and `null` pass unchanged. |
| JSX attribute, state setter | the declared type | |
| Native binding argument | the declared kind | [Section 21](#21-native-bindings) |
| JSON decode target | not an implicit conversion | [Section 14](#14-json) |

Conversions run after the expression is evaluated, in normal evaluation order, and have
no effects. Array destructuring (`[a, b] = [b, a]`) converts each value to its own target.

### 5.3 Compound assignment

`x op= e` means `x = x op e` with `x`, and its object and index, evaluated once
([expr.assign]/6). `++x` is `x += 1` and has the new, stored value. `x++` does the same and
has the old value. The result converts back to the type of `x`.

```ts
let level: u8 = 250;
level += 10;          // 260 in i32, stored as 4; warns (98119) unless level is proven <= 245
let n: int = 10;
n *= 1.5;             // 15 in f32, then conversion to int under the usual write-back rules
```

The write back has its own warning rule in [11.3](#113-write-back).

### 5.4 Where types must match exactly

These positions share storage or code. Nothing converts, and a mismatch is an error.

| Case | Error | Suggested fix |
|---|---|---|
| `u8[]` to `i32[]`; `Map`, `Set`, `Promise`, `State`, `Shared` or typed arrays with different numeric arguments | 98019 | `list.map(v => i32(v))`, or change the declaration |
| A stored object to a type whose field has another numeric type, also if `readonly` | 98019 | copy it with a spread literal |
| A function **value** whose parameter or result has another numeric type, unless the adapter rule below applies | 98020 | `v => f(v)` |
| A method override, or a method or function field that implements an interface member, whose parameter or result has another numeric type | 98020 | use the declared types |
| A union with two numeric types | 98021 | one type, or a tagged union |

**Adapters.** A call through a function value passes values, so it may convert them. When a
function is passed **directly as an argument** and only numeric types differ, the compiler
passes an adapter that converts the arguments, calls the function and converts the result, with
the normal warnings. `bytes.map(double)` works with `function double(x: int): int`. The rule
covers:

1. functions declared at module level and static methods. There is one adapter for each function
   and target signature in the program, so passing the same function twice to the same parameter
   type gives the same function value, and removing a listener by its function works;
2. any function passed to a built-in array method, which never keeps it.

Everywhere else (an assignment to a variable or field, a container of functions, a nested function
passed to other code) the function value itself is stored, its identity may matter, and 98020
applies.

C++ draws the same lines: `std::vector<uint8_t>` is not `std::vector<int>`, an override must have
the same parameter types, a raw function pointer must match exactly (k), and
`std::function<int(uint8_t)>` accepts an `int(int)` function and converts (checked with Clang).

### 5.5 Generic code

A type parameter `T` that a numeric type can replace has no single machine type inside the
generic body.

1. A value of type `T` can be stored, passed, returned, compared with `===` and `!==` to another
   `T`, tested with `typeof`, written as text, and converted **explicitly** (`int(value)`,
   `f64(value)`, `u8.wrap(value)`). These operations use the kind that the value carries at run
   time, as today. `Box<u8>` and `same<T>(a: T, b: T)` work in one compiled body.
2. Arithmetic, ordering, `Math` functions, and implicit conversion between `T` and a concrete
   numeric type are error 98026: "`T` has no machine type here. Use a concrete type, or convert
   with f64(value)." Today these are rejected with less clear messages.
3. At the call, arguments convert to the inferred `T` before the call.

C++ templates compile the body once for each type and allow everything. SilicTS can add that later
without changing a program that is accepted now, because the operations of rule 1 have the same
result in each instance. It is not part of N1: it needs a compiled copy for each type, which costs
flash, and the SDK does not use it.

## 6. Explicit conversions

| | |
|---|---|
| Guideline | 5: keep `u8(x)` checked; add truncating, wrapping and saturating forms; an explicit conversion silences the warning. |
| C++ | `static_cast` gives the same result as the implicit conversion, including the undefined float case. The draft has `std::in_range` and `std::saturating_cast`. Pitfall: a cast hides a wrong value. |
| Today | `T(x)` is checked for every kind and accepts numeric strings (`runtime/src/primitives.rs:202-258`). There are no other forms. |
| Rule | The forms below. |
| Reason | The name says what happens to a value that does not fit. |

For an integer type `T`, including `usize`, `isize`, `int` and `uint`:

| Form | Meaning | Can fail |
|---|---|---|
| `T(x)` | the same value | fatal |
| `T.trunc(x)` | drops a fraction; the rest must fit | fatal |
| `T.wrap(x)` | keeps the low bits | no |
| `T.saturate(x)` | the nearest value of the range | no |
| `T.tryFrom(x): T \| undefined` | the same value, or `undefined` | no |
| `T.parse(text, radix?): T \| undefined` | the value of the text, or `undefined` | no |
| `T.MIN`, `T.MAX` | typed constants | |

Results for each class of input:

| Input | `T(x)` | `T.trunc(x)` | `T.wrap(x)` | `T.saturate(x)` | `T.tryFrom(x)` |
|---|---|---|---|---|---|
| integer in range | `x` | `x` | `x` | `x` | `x` |
| integer out of range | fatal | fatal | `wrap(x, T)` | `clamp(x, T)` | `undefined` |
| float, integral, in range (`-0.0` gives 0) | `x` | `x` | `x` | `x` | `x` |
| float with a fraction, `trunc0(x)` in range | fatal | `trunc0(x)` | `trunc0(x)` | `trunc0(x)` | `undefined` |
| finite float, `trunc0(x)` out of range | fatal | fatal | `wrap(trunc0(x), T)` | `clamp(trunc0(x), T)` | `undefined` |
| `+Infinity`, `-Infinity` | fatal | fatal | 0 | `MAX(T)`, `MIN(T)` | `undefined` |
| NaN | fatal | fatal | 0 | 0 | `undefined` |
| `bigint` in range | value | value | value | value | value |
| `bigint` out of range | fatal | fatal | `wrap` | `clamp` | `undefined` |
| `string` | value; fatal if malformed or out of range | error | error | error | error |

- `T.saturate` of a float has the same result as the implicit conversion. `T.wrap` of a
  float equals JavaScript's `ToInt32` family, so `i32.wrap(x)` replaces `x | 0`.
- `T(text)` keeps today's grammar: an optional sign, then decimal, `0x`, `0b` or `0o`
  digits, with surrounding spaces allowed. `T.parse(text)` accepts the same grammar. With a
  `radix` from 2 to 36 it accepts digits of that radix without a prefix.
- A fatal conversion reports the position of the call, the target type and the value:
  `u8(300): the value is outside 0..255`.
- If the input is proven to fit, the conversion must compile to no check. If it is proven
  **not** to fit, warning 98111 says that the call always fails.

`f32(x)` and `f64(x)` round once and never fail for a number or a `bigint`. A string is
rounded once, directly to the target, and is fatal if malformed. `f32.parse(text)` and
`f64.parse(text)` return `undefined` instead. `f32.MAX`, `f32.MIN_POSITIVE`, `f32.EPSILON`
and the `f64` ones are typed constants. There is no `wrap`, `trunc` or `saturate` for
floats. `Number(x)` stays as a conversion to `f64` with JavaScript's text rules.

`as`, `<T>x` and `satisfies` **never convert**. `x as u8` with another numeric type is
error 98024 with the fix "write `u8(x)`, `u8.wrap(x)` or `u8.saturate(x)`". An assertion
must never establish a representation (AGENTS.md).

```ts
const a = u8(value);                     // fatal if value does not fit
const b = u8.wrap(hash);                 // low 8 bits
const c = u8.saturate(level);            // 0..255
const port = u16.tryFrom(input) ?? 8080;
```

## 7. Integer arithmetic

| | |
|---|---|
| Guideline | 6: division truncates; wrap in the result type; two's complement; a defined division error; no overflow panics. |
| C++ | Signed overflow, `MIN / -1`, division by zero and large shift counts are undefined ([expr.pre]/4, [expr.mul]/4, [expr.shift]/1). Pitfall: optimizers remove code that depends on them. |
| Today | Already defined for equal types: wraps, fatal on a zero divisor, `MIN / -1` is `MIN`, shift counts are masked (`runtime/src/primitives.rs:265-366`). |
| Rule | Today's rules, applied in the C++ result type. |
| Reason | The same instructions as optimized C++ with `-fwrapv`, without undefined cases. |

### 7.1 Addition, subtraction, multiplication, unary minus

`a op b` converts both operands to the result type `R`
([section 4](#4-promotions-and-usual-arithmetic-conversions)) and gives
`wrap(exact result, R)`. Unary `-` and `+` promote first: `-u8Value` is an `i32`, and
`-u32Value` wraps in `u32` (98117). `u8(200) + u8(100)` is 300, an `i32`; only storing it in
a `u8` gives 44. `Math.imul(a, b)` is the 32-bit product as an `i32`.

### 7.2 Division and remainder

- `a / b` is the exact quotient, truncated toward zero. `a % b` is `a - (a / b) * b`, so
  it has the sign of `a`.
- A zero divisor is the existing fatal error. Both operands are evaluated first.
- `MIN / -1` is `MIN`, and `MIN % -1` is 0.
- A fraction needs a floating operand: `f32(sum) / count`. 98113 warns when an integer
  quotient is used where a fraction seems to be wanted.

The zero test is one `beqz` on the LX7 and is omitted if the divisor is proven non-zero.
The `-1` case is omitted if the divisor is proven not to be -1 or the dividend not to be
`MIN`. Division by a constant needs neither.

### 7.3 Shifts

The left operand is promoted and gives the result type `R`. The count uses its low bits:
`n & (bits(R) - 1)`. A floating operand or count is error 98022.

- `a << n` is `wrap(a * 2^n, R)`.
- `a >> n` copies the sign bit for a signed `R` and inserts zeros for an unsigned `R`.
- `a >>> n` converts the promoted left operand to the unsigned type of the same width,
  shifts in zeros, and has that **unsigned** type. `x >>> 0` is the `u32` with the same
  bits as the `int` `x`.

C++ leaves a count outside `0..N-1` undefined. C# and Java mask exactly as above: five bits
for 32-bit operands, six for 64-bit operands. The LX7 `ssl` and `ssr` instructions use the
low five bits themselves (k), and GCC drops the mask. Espressif Clang does not: `a << (n & 31)`
costs two extra instructions (`out/numeric/critic-performance/more.s`). The AOT compiler therefore
omits the mask for a count that is proven in range, which includes every constant, and uses the
funnel shift form (`llvm.fshr(0, a, n)`) for `>>>`, which needs no mask. 98116 warns about a
count that is proven out of range.

### 7.4 Bitwise operators

`& | ^` use the table of section 4, and `~` promotes. A floating operand is error 98022;
C++ rejects it too (k). The fix is `i32.wrap(x)`. So `~u8(0)` is -1 (an `i32`), and
`let m: u8 = ~flags` with `flags: u8` stores the eight complemented bits without a warning
([ring rule](#125-the-ring-rule)).

Operands with different signedness:

- `&` never gives 98105. A negative signed operand stands for "all higher bits set", and the
  result is the exact integer result: `flags & ~0x0F` with a `u64` `flags` clears four bits.
- `|` and `^` in 32 bits (`u32 | i32`) do not give it either, because the 32 bits are the same
  either way.
- `|` and `^` with a **wider** unsigned result give 98105 unless the signed operand is proven
  non-negative. The sign extension sets the upper bits: `flags |= 1 << 31` with a `u64` `flags`
  sets 33 bits. Write `flags |= u64(1) << 31`.

## 8. Comparison, equality, keys and switch

| | |
|---|---|
| Guideline | 6: signed and unsigned comparisons must be mathematically correct. |
| C++ | `-1 < 1u` is false, because both convert to unsigned. C++20 added `std::cmp_less` ([utility.intcmp]) as a correct form. |
| Today | Comparing different native types is rejected. The runtime can already compare integers and floats exactly (`runtime/src/primitives.rs:142-160`). |
| Rule | Every comparison compares the mathematical values of its operands. |
| Reason | Guideline 6. |

### 8.1 Ordering

`< <= > >=` on any two kinds compare the exact real values. If an operand is NaN the result
is false. A constant first adapts by [2.5](#25-constant-next-to-a-typed-operand), so
`ratio > 0.1` with an `f32` `ratio` is an `f32` comparison. Against an integer, round a
floating literal to `f32` and compare the exact integer to that selected value. For
`n: i64` holding 16,777,217, `n > 16777217.0` is true because the literal rounds to
16,777,216. With `n > f64(16777217.0)` it is false. No conversion of `n` is required.

| Operands | Code on the LX7 |
|---|---|
| same kind, or both promoted to `i32` | one branch |
| `i32` with `u32`, sign proven | one branch |
| `i32` with `u32`, unproven | a sign test and one unsigned compare |
| `i32` with `f32`, integer proven within ±2^24 | `float.s` and one compare |
| `i32` with `f32`, unproven | about 12 instructions (est.) |
| any integer with a floating **constant** | one integer compare: `n < 2.5` is `n < 3`, computed at compile time |
| `i64` or `u64` with a float; anything else with an `f64` | helper or soft-float call |

A comparison that the operand types or proven ranges decide gives 98120: `byte < 0`,
`byte === 300`, `i >= 0` with an unsigned `i`.

### 8.2 Equality and switch

`===`, `!==`, `==` and `!=` between numeric kinds compare the mathematical values:
`u8(1) === f64(1)` is true, NaN differs from everything, `0.0 === -0.0` is true. `switch`
uses `===`, and each `case` constant adapts to the subject. A `case` constant that repeats an
earlier one can never match and gives 98120.

`indexOf`, `lastIndexOf` and `includes` compare the searched value with each element in the same
way, without converting it: `bytes.includes(300)` is false, as with C++ `std::find` (checked with
Clang). The code tests once whether the value fits the element type, and then compares in that
type. `includes` also finds NaN.

`f32Value === 0.1` is true if `f32Value` holds `f32(0.1)`, because the constant adapts. In
C++ it is false. A typed `f64` operand does not adapt, and the comparison is exact.

### 8.3 Map and Set keys

A key converts to the declared key type before the operation
([5.2](#52-where-implicit-conversions-apply)). So all numeric keys of one container have
one kind. A key is a stored value, so it converts like one, as in C++; `m.get(300)` on a
`Map<u8, V>` warns. Keys are compared by SameValueZero: NaN equals NaN, and `-0.0` equals `0.0`. A
union key type (`string | int`) has at most one numeric member. No key is converted between
kinds at run time.

### 8.4 Sorting and truthiness

`Math.min`, `Math.max` and every numeric comparison of a sort use this ordering. A
comparator `(a, b) => a - b` can wrap for 32-bit values; documentation recommends
`a < b ? -1 : a > b ? 1 : 0`. A number is false in a condition if it is 0, `-0.0` or NaN.

## 9. Floating point

| | |
|---|---|
| Guideline | 6: deterministic. 7: use the hardware FPU. |
| C++ | Excess precision is allowed ([expr.pre]/6), compilers may contract `a * b + c`, and `-ffast-math` changes results. Pitfall: the same source gives different digits on different targets. |
| Today | `f32` and `f64` round per operation. Two conversions round twice: `i64`/`u64` to `f32`, and decimal text to `f32` (`runtime/src/primitives.rs:202-247`, `aot/src/scalar/conversion.rs:45-56`). |
| Rule | IEEE 754, round to nearest even, one rounding per operation and per conversion. |
| Reason | The simulator and the board must print the same numbers (guideline 8). |

1. `+ - * /` on `f32` are the binary32 operations, and on `f64` the binary64 operations,
   each rounded once. `%` is the exact `fmod` result with the sign of the dividend.
2. **No contraction.** A multiplication and an addition are never fused. The AOT compiler
   must prevent this in the target backend too: Espressif Clang forms `madd.s` from
   separate LLVM operations even with contraction off. Wave 2 uses
   `llvm.arithmetic.fence`. `Math.fma` may be added later as an explicit operation.
3. **No fast-math**: no reassociation, no reciprocal approximation, and no assumption that
   NaN, infinities or `-0.0` do not occur. A transformation is allowed only if the compiler
   proves that no observable bit changes.
4. Subnormal values are kept. A floating division by zero gives an infinity or NaN.
5. The sign and payload of a NaN are unspecified, also in bytes that a program writes
   through a view. This is the only permitted difference between executors.
6. `f32` uses the FPU: `add.s`, `sub.s`, `mul.s`, compares, `float.s`, `trunc.s`. An `f32`
   division is a library call with Espressif Clang (`__divsf3`). A division by a constant
   power of two must become a multiplication where the reciprocal is exact.
7. `f64` is software arithmetic on the ESP32-S3. It stays available. Where the table of
   section 4 makes an `f32` expression an `f64` one, 98115 says so.

## 10. Math

| | |
|---|---|
| Guideline | 3 and 7. |
| C++ | `<cmath>` has `float` and `double` overloads, and integers convert to `double` (k). `abs(INT_MIN)` is undefined (k). Pitfall: C's `abs` against `fabs`. |
| Today | Every function is `number` to `number`. `sin`, `exp` and others use the host library (`runtime/src/values.rs:2943-2963`), so simulator and board may differ in the last digit. |
| Rule | Keep the kind where possible; `f32` in, `f32` out. |
| Reason | One FPU or integer instruction instead of software double calls. |

| Function | Integer argument of type `T` | `f32` | `f64` |
|---|---|---|---|
| `abs(x)` | `T`, integer code; `abs(MIN)` wraps to `MIN` | `f32` | `f64` |
| `sign(x)` | `int`: -1, 0, 1 | `f32` | `f64` |
| `min(a, …)`, `max(a, …)` | [common type](#44-common-type) of all arguments | same | same |
| `floor`, `ceil`, `round`, `trunc` | `T`, the same value; 98113 if the argument is a quotient that they would round differently | `f32` | `f64` |
| `sqrt`, `sin`, `cos`, `tan`, `log`, `exp` | `f32` unless the destination requests `f64` | `f32` unless the destination requests `f64` | `f64` |
| `pow(a, b)` and nonconstant `a ** b` | the same for two integers | `f32` unless an operand or the destination is `f64` | `f64` |
| `clz32(x)` | `int`; the argument converts to `u32` by `wrap` | error 98022 | error 98022 |
| `imul(a, b)` | `int`; the arguments convert to `i32` by `wrap` | error 98022 | error 98022 |

- `min` and `max` select the mathematically smallest or largest argument and convert it
  to the common type. NaN gives NaN, and `-0.0` is less than `0.0`. At least one argument
  is required.
- `round` rounds halves toward +Infinity, as JavaScript does. (C's `round` rounds them away
  from zero (k).)
- Constants follow [2.5](#25-constant-next-to-a-typed-operand). With integer `n`,
  `Math.sqrt(n)`, `Math.pow(n, 2)` and `Math.sin(0.5)` each default to `f32`.
  `const root: f64 = Math.sqrt(n)` selects `f64`, including when `n` is `f32`.
  For `x: f32`, `const y: f64 = Math.sqrt(Math.sin(x))` selects `f64` for both
  calls. In `const t = Math.sin(x)` followed by `const y: f64 = t`, the call
  uses `f32` and only the stored result widens.
- `floor`, `ceil`, `round` and `trunc` of a float return a **float**, as in C++. Storing
  the result in an integer warns only about the range (98107). Write
  `int.saturate(Math.round(x))`, or test the range first. The generated code is the same:
  `floor.s`, `ceil.s` or `trunc.s` gives the integer directly.
- `Math.floor(a / b)` with two integers is `a / b`, which rounds toward zero. For a dividend that
  is not negative and a positive divisor this is the JavaScript result, so
  `Math.floor(chunk.length / 2)` is correct and silent, and `Math.trunc(a / b)` always is. For -7
  and 2 the result is -3, not the -4 of JavaScript, and `Math.ceil` and `Math.round` have no
  effect. 98113 marks only these places. Write `(a + b - 1) / b` or `Math.ceil(f32(a) / b)`.
- `sqrt` is correctly rounded. `sin`, `cos`, `tan`, `log`, `exp` and `pow` must come from
  **one portable implementation**, compiled into interpreter, AOT and firmware, so that
  the results have the same bits. The compiler must not fold them with the build
  machine's library.

Declaration files use generics (`floor<T extends f32 | f64>(x: T): T`), because TypeScript
cannot select an overload by numeric kind. The checker applies the table.

## 11. Warnings

| | |
|---|---|
| Guideline | 4: warnings by default, legal, no run-time cost, silent for proven cases. |
| C++ | `-Wconversion`, `-Wsign-conversion`, `-Wfloat-conversion`, `-Wdouble-promotion`, `-Wsign-compare`. `-Wconversion` is not in `-Wall`. Clang 20.1.8 still warns for `if (i >= 0 && i <= 255) c = i;` (measured, `out/numeric/spec/cxx/warn2.txt`). |
| Today | Every diagnostic is an error. One advisory exists, `SILICTS_CYCLE` (`compiler/index.mjs:159`, printed at `tools/silicts.mjs:389`). |
| Rule | The catalogue below, through the same `warnings` channel, and as TypeScript `Warning` diagnostics in editors. |
| Reason | Guideline 4. |

### 11.1 General rules

1. A warning is reported once for each source expression, at the expression that converts.
   If several codes apply to one conversion, only the first in this order is reported:
   98102, 98110, 98111, 98113, 98114, 98112, 98106, 98107, 98103, 98101, 98108, 98123, 98115,
   98109, 98105. If 98115 was reported inside an expression, 98109 is not reported for its
   result: the cause is the operand, and `f32(...)` around the result would keep the software
   arithmetic.
2. A message names the source type, the destination type and the effect, and then gives a
   fix. If the value is known, the message states the resulting value.
3. A warning is suppressed where [section 12](#12-safety-analysis) proves that no value can
   change. At one place it is suppressed by an explicit conversion
   ([section 6](#6-explicit-conversions)). There is no comment directive.
4. Warnings never change generated code, and generated code never depends on whether a
   warning was shown.
5. SDK sources must have no warnings; a test enforces it. Warnings inside `node_modules`
   are hidden unless the configuration asks for them.

### 11.2 Catalogue

Messages show example values. "Proven" refers to section 12. **All are on by default**
(guideline 4).

| Code, category | Trigger | Message |
|---|---|---|
| 98101 `narrowing` | integer to an integer type with fewer bits, value not proven inside the destination range | `Implicit conversion from 'i32' to 'u8' keeps only the low 8 bits. Use u8(x) to check the value, or u8.wrap(x) if this is intended.` |
| 98102 `constant` | integer constant outside the destination range | `The value 300 does not fit 'u8' (0..255) and becomes 44.` |
| 98103 `sign` | integer to a type of other signedness that is not narrower, value not proven inside its range | `Implicit conversion from 'i32' to 'u32' turns a negative value into a large positive one. Use u32(x) to check it, or u32.wrap(x).` |
| 98104 `inferred-narrow` | write-back ([11.3](#113-write-back)) to a binding whose 8- or 16-bit type was **inferred**, result not proven in range | `'sum' is 'u8' because of its initializer, so this addition can wrap at 256. Write 'let sum: int' or 'let sum: u8'.` |
| 98105 `sign-mixing` | in `+ - * / %`, in a common type, or in `\|` and `^` with a result wider than the promoted signed operand, a signed operand converts to an unsigned result type, is not proven non-negative, and the [ring rule](#125-the-ring-rule) does not cover the enclosing expression | `'i32' and 'u32' combine as 'u32', so a negative left operand becomes a large positive value.` |
| 98106 `fraction` | float to integer, value not proven integral | `Implicit conversion from 'f32' to 'int' drops the fraction. Use int.trunc(x), or round first.` For a constant: `3.7 becomes 3.` |
| 98107 `float-range` | float to integer, proven integral, but not proven in range; or it can be NaN and 0 is not a value that the proven range allows ([12.6](#126-when-a-conversion-is-silent)) | `Implicit conversion from 'f64' to 'int' limits values to -2147483648..2147483647 and turns NaN into 0. Use int.saturate(x) if this is intended, or int(x) to check.` |
| 98108 `int64-to-float` | 64-bit integer to `f32` or `f64`, not proven exact; integer constant that is rounded | `Implicit conversion from 'i64' to 'f32' is exact only up to 16777216. Subtract or divide in 'i64' first, or use f32(x).` |
| 98123 `int32-to-f32` | 32-bit integer to `f32`, not proven exact | `Implicit conversion from 'i32' to 'f32' is exact only up to 16777216. Use f32(x), or a 16-bit source type.` |
| 98109 `float-precision` | `f64` to `f32`, value not proven to be an exact `f32` | `Implicit conversion from 'f64' to 'f32' keeps about 7 of 16 digits. Use f32(x) if this is intended.` |
| 98110 `constant` | finite, nonzero floating constant that becomes an infinity or 0 as `f32` | `1e40 is too large for 'f32' and becomes Infinity.` |
| 98111 `overflow` | typed arithmetic proven to wrap for every input; or an explicit checked conversion proven to fail | `This 'i32' multiplication always overflows: 1000000 * 10000 becomes 1410065408. Convert one operand with i64(x).` |
| 98112 `late-widening` | a 32-bit `* + - <<`, not proven free of overflow, converts to a 64-bit type or `f64` | `This product is computed in 'i32' and can wrap before it becomes 'i64'. Convert one operand first: i64(a) * b.` |
| 98113 `integer-quotient` | a non-constant integer quotient, not proven exact, that converts to a float, is the other operand of a floating operation, is the argument of `ceil` or `round`, is the argument of `floor` and not proven to have a non-negative dividend and a positive divisor, or is written into text or JSX; also through an unannotated binding that is used in such a place. Never for `trunc`. | `Both operands are integers, so the fraction is lost before the result becomes 'f32'. Write f32(a) / b, or int(a / b) if this is intended.` For a rounding function: `The integer division already rounds toward zero, so Math.ceil has no effect. Write (a + b - 1) / b, or Math.ceil(f32(a) / b).` |
| 98114 `integer-quotient` | constant integer division with a remainder | `1 / 3 is an integer division and gives 0. Write 1.0 / 3.` |
| 98115 `double-promotion` | On targets without binary64 hardware, a typed `f32` operand promotes to `f64` through a typed `f64` operand. Report once per expression. An explicit `f64` destination alone does not trigger this warning. | `This calculation promotes 'f32' to software 'f64'. Convert the 'f64' operand to f32 if that precision is sufficient.` |
| 98116 `shift-count` | count proven outside `0..bits-1` | `Shift count 40 is outside 0..31 for 'i32'. Only its low 5 bits are used: 8.` |
| 98117 `unsigned-negation` | unary `-` on `u32`, `u64` or `usize`, not proven 0 | `Negating a 'u32' wraps: 1 becomes 4294967295. Convert first: -i64(x).` |
| 98118 `zero-divisor` | integer divisor proven 0 | `This division always fails, because the divisor is 0.` |
| 98119 `write-back` | write-back ([11.3](#113-write-back)) to an 8- or 16-bit variable, result not proven in range, not covered by 98104 | `This 'u8' addition can wrap at 256. Write level = u8.wrap(level + 10) if this is intended, or u8.saturate(level + 10).` |
| 98120 `constant-comparison` | a comparison that types or proven ranges decide; a searched value that no element can equal; a repeated `case` constant | `A 'u8' is never below 0, so this comparison is always false.` |
| 98121 `float-index` | a float used as an index, not proven integral and free of NaN | `An index of type 'f32' drops its fraction.` |
| 98122 `element-copy` | a whole-array copy (`new Uint8Array(ints)`, `set`, spread) where one element would give 98101, 98103, 98106, 98108, 98109 or 98123 | `Copying 'i32' elements to 'u8' keeps only the low 8 bits of each.` |

Precedents for the less usual ones: 98112, clang-tidy
`bugprone-implicit-widening-of-multiplication-result`; 98113, clang-tidy
`bugprone-integer-division` (k); 98115, `-Wdouble-promotion`; 98120, Clang's
`-Wtautological-compare` group (k).

### 11.3 Write-back

A **write-back** is `x++`, `x--`, `x op= e`, `x = x op e` or `x = e op x` where `x` has an 8-
or 16-bit integer type, `op` is one of `+ - * << & | ^`, and `e` is an integer whose value is
proven, by its type or by its range, to fit the type of `x`.

C++ promotes `level + 1` to `int`, so a write-back is a narrowing conversion. Guideline 3 names
compound assignment, increment and decrement among the implicit conversions, and guideline 4
asks for a warning by default. So a write-back **warns** unless the result is proven to fit, with
its own code and a message about wrapping:

- 98104 if the type of `x` was inferred, because then nobody chose the width;
- otherwise 98119.

The separate code lets a project that uses wrapping counters set `"write-back": "off"`. GCC has
the separate option `-Warith-conversion` for the same reason, and Clang 20.1.8 with
`-Wconversion -Wsign-conversion` is silent for `c++`, `c += 1`, `c = c + 1`, `c -= 10`,
`c *= gain` and `c <<= 1` (measured). A prototype checker found four such places in 109 example
files, all in the example that shows wrapping, so the default costs little.

Only 8- and 16-bit variables are affected. `count++` with an `int` `count` and
`sum += byte` with a `u32` `sum` convert nothing: their arithmetic wraps in the type of the
variable, by guideline 6, without a message.

Every other narrowing store has its ordinary code: `level += count` with `count: int`,
`level += 300` (98101, with the constant named), `c = a + b` with a `u8` `c`, and every compound
assignment that involves a float.

### 11.4 Configuration

`silicts.json` is searched from the entry file upward to the project root. The command line
and the editor plugin both read it, so both show the same list. The unit of checking is an
**entry graph**: one entry file, everything it imports, and one target. The optional key
`"entries": ["src/main.tsx"]` names the entry files for the editor. Without it, the editor uses the
open file as the entry.

```json
{
	"target": "es3c28p",
	"numericWarnings": {
		"default": "warn",
		"write-back": "off",
		"sign-mixing": "error",
		"libraries": "off"
	},
	"warningsAsErrors": false
}
```

- A category has the value `off`, `warn` or `error`. `default` sets every category that is not
  named.
- `"warningsAsErrors": true`, or `--warnings-as-errors`, fails the build after all warnings
  were listed. `--warning <category>=<value>` changes one category for one run.
- `libraries` applies to code in `node_modules`.
- An unknown category is an error, so a spelling mistake cannot disable a check silently.
- The command line prints `file:line:column: warning 98101: text` and ends with the number of
  warnings per category.
- Types of bindings follow from one file ([3.2](#32-assignment-analysis)), so a file that two
  entries share has the same types in both. Only three things can differ between entry graphs: the
  target (`usize` with `i64`, `isize` with `u32`, 98115), the settings above, and whether some
  accessor has the name of a tracked property ([12.2](#122-what-is-tracked)). The editor checks a
  shared file for each entry, shows each message once, and names the entry if a message does not
  apply to all.

## 12. Safety analysis

| | |
|---|---|
| Guideline | 4: no warning for a conversion that is proven safe. 7: remove checks by compile-time proofs. |
| C++ | Compilers warn from types and a few constant patterns. The optimizer's range analysis runs later and does not inform the warnings. |
| Today | `compiler/numeric-inference.mjs` knows whole, fractional and declared facts per binding. The AOT compiler has its own range analysis (`aot/src/scalar/integer.rs:83-148`). |
| Rule | One flow-sensitive analysis inside each function, defined below. |
| Reason | Its result is visible to users. The same source must give the same warnings in every tool. |

The analysis only suppresses messages. It is never an input to code generation: the AOT
compiler proves everything again from verified IR
([section 23](#23-what-each-component-must-guarantee)).

### 12.1 Facts

- **Integer fact**: an interval `[lo, hi]` of exact integers, and a factor `m >= 1` that
  divides every value.
- **Float fact**: an interval `[lo, hi]` of reals and infinities, and the flags `mayNaN`,
  `integral`, and `single` (every value is exactly an `f32`).
- The first fact of a typed value is its type: `range(K)`, or all floats with `mayNaN`. A
  literal type gives the hull of its values.
- SDK results can declare a smaller range. One table states them: `length`, `byteLength` and
  `size` in `0..1048576`; calendar fields; clocks in `0..2^53-1`; percentages of widget events;
  and similar. The runtime must guarantee each entry, and a test checks it.

### 12.2 What is tracked

Facts are kept, per function, for:

1. parameters and local variables, except a variable that some closure reads or writes and
   that is written anywhere after its initialization;
2. property paths of at most two names that start at such a variable or at `this`
   (`this.level`, `p.inner.x`), until the next invalidation, if **every** member of the path is a
   data property.

A member counts as a data property if one of these holds; otherwise the path is not tracked:

- it is a `#` field;
- it belongs to a built-in or SDK type and the table of 12.1 lists it (`length`, `byteLength`,
  `size`, `State.value`);
- it is a `private` field, which no other class can implement, or no accessor of that name is
  declared in the entry graph; **and** no property-definition built-in (`Object.defineProperty` and
  similar) is called in the entry graph with that name or with a name that is not constant.

Without these conditions, a `readonly raw: int` of an interface could be a getter that returns
another value at the second read.

Array elements, call results, captured variables that are written later, and module
variables that are written after initialization have the fact of their type. A captured or
module variable that is never written after initialization has the fact of its initializer.

### 12.3 Control flow

1. **Assignment** gives the variable the fact of the converted value and removes the
   property facts that start at it.
2. **Branches** refine the facts on the true and the false edge. Understood conditions are
   `< <= > >= === !== == !=` between any expressions with facts, where a tracked place is
   refined; `!`, `&&`, `||` and parentheses; truthiness; `isNaN(x)` and `isFinite(x)`;
   `Math.floor(x) === x` and the same with `trunc`, `ceil` and `round`;
   `T.tryFrom(x) !== undefined`; `typeof`. A float
   comparison other than `!==` and `!=` that is true proves that neither side is NaN.
   `switch` refines like a chain of `===`. A constant takes part with the value it has after it
   adapted to the other operand.

   A condition on `-x`, `x + c`, `x - c` or `Math.abs(x)` of an integer place `x` refines `x` only
   if the fact of `x` **before** the condition proves that neither the conversion of `x` to the
   type of that operation nor the operation itself can wrap. `x >= 0 && x + 1 <= 255` with an
   `int` `x` therefore proves only `x >= 0`: `x + 1` wraps for 2147483647. The same condition on a
   `u8` `x` refines it, because the addition runs in `int`. For a float `x`, only `-x` and
   `Math.abs(x)` refine, because they are always exact.
3. **Early exits** (`return`, `throw`, `break`, `continue`, a call of type `never`) remove the
   path.
4. **Joins** take the hull of the intervals, the greatest common divisor of the factors,
   *or* of `mayNaN`, and *and* of `integral` and `single`. A property fact stays only if every
   incoming path has it.
5. **Loops.** The loop head joins its entry and all back edges. From the third join on, a
   bound that still grows moves to the next **threshold**. Thresholds are the ends of every
   kind, -1, 0, 1, 2^20, 2^24, 2^53, and `c - 1`, `c`, `c + 1` for every integer constant `c`
   in the function. After nothing changes, exactly two more passes without this step
   recover tighter bounds. Blocks are visited in reverse postorder.
6. **Everything that can run other code** removes all property facts: a call, `new`, a tagged
   template, `await`, `yield`, a read or write of an accessor, an iterator step over anything but a
   built-in container, and a conversion of an object to text or to a primitive. Tracked local
   variables keep their facts, because no other code can write them.
7. **Stores.** A store to `.name`, also by destructuring or `delete`, removes every property fact
   whose path contains `name` **at any position**, because the object may have another alias.
   (`p.inner = other` removes the fact on `p.inner.level`.) A store to an element with an integer
   key removes every fact on a `length`, because `list[list.length] = v` grows the list. A store
   with any other computed key removes all property facts.
8. **`try`.** `catch` and `finally` also run after a `throw`, `return`, `break` or `continue`
   inside the `try` block, so rule 3 does not protect them. At the start of `catch`, the state is
   the one at the start of `try`, but every variable that the `try` block writes has the fact of
   its type, and there are no property facts. `finally` starts in the same way, for the variables
   that `try` or `catch` writes.
9. A function with more than 4,096 basic blocks is not analysed. All its facts are type facts.

For `for (let i = 0; i < n; i++)` with an `int` `n`, these rules give `i` in `0 .. hi(n) - 1`
inside the body and prove that `i + 1` does not overflow.

### 12.4 Transfer rules

`E` is the exact interval of the mathematical result for the converted operands. If `E` lies
in the range of the result type, the new fact is `E`. Otherwise an overflow is possible, and
the new fact is the whole range of the type.

| Operation | `E` for integers |
|---|---|
| `a + b`, `a - b`, `a * b` | interval arithmetic; factors: gcd, gcd, product |
| `a / b` | hull of the quotients of the ends, with 0 removed from `b`; exact if `b` is a constant that divides the factor of `a` |
| `a % b`, with `B` the largest absolute value of `b` | `0 .. min(hi(a), B - 1)` if `a >= 0`; otherwise `-(B - 1) .. B - 1`, cut by the sign of `a`; `a` itself if its absolute value is always below that of `b` |
| `a & b` with `b` in `0..h` | `0 .. h`; with both non-negative, up to the smaller `hi` |
| `a \| b`, `a ^ b`, both non-negative | `0 .. 2^k - 1` with the smallest `k` that holds both |
| `~a` | `-hi - 1 .. -lo - 1` for a signed result; `MAX - hi .. MAX - lo` for an unsigned one |
| `a << c` with `c` in `c1..c2` | hull of the ends times `2^c1` and `2^c2`; factor times `2^c1` (*) |
| `a >> c` with `c` in `c1..c2` | hull of the ends divided by `2^c1` and `2^c2`, rounded down (*) |
| `a >>> c` with `c` in `c1..c2` | like `>>` if `a >= 0`; otherwise `0 .. MAX >> c1` (*) |
| `min`, `max`, `abs`, `sign` | on the ends |
| implicit integer conversion to `T`, `T.wrap` | the fact if it lies in `range(T)`; otherwise `range(T)` |
| implicit float conversion, `T.saturate` | the truncated fact cut to `range(T)`, with 0 added if `mayNaN` |
| `T(x)`, `T.trunc(x)`, after they return | the fact cut to `range(T)` |

(*) Only if `0 <= c1` and `c2 < bits(R)`. A count outside that range is masked
([7.3](#73-shifts)), so `v >> 32` is `v`; the fact is then the range of the type. With this rule
`1 << bit` is in `1..128` inside `for (let bit = 0; bit < 8; bit++)`.

Other combinations give the range of the type. For floats, interval ends are rounded
outward. `floor`, `ceil`, `round` and `trunc` set `integral`. Sums, differences and products
of `integral` values stay `integral`. An integer converted to a float is `integral` and not NaN.

An operation on floats may give NaN if an operand may be NaN, or if its intervals allow one of
these cases:

| Operation | NaN is possible if |
|---|---|
| `a + b`, `a - b` | infinities can cancel: opposite signs for `+`, the same sign for `-` |
| `a * b` | one operand can be 0 and the other infinite |
| `a / b` | both can be 0, or both can be infinite |
| `a % b` | `a` can be infinite, or `b` can be 0 |
| `sqrt(a)`, `log(a)` | `a` can be below 0 |
| `sin`, `cos`, `tan` | `a` can be infinite |
| `pow`, `**` | always, unless a constant exponent excludes it |
| `min`, `max`, `abs`, `floor`, `ceil`, `round`, `trunc`, `exp`, `sign` | only from an operand |

If NaN is possible in a multiplication or a division, or if the divisor can be 0, the interval is
the whole range.

These rules are one table in `compiler/numeric-rules.mjs`. The vectors in
`tests/fixtures/numeric-ranges.json` run in the compiler tests and in the AOT tests.

*Verified.* The shift, guard, mixed-sign, ring and NaN rules were checked in full or by large
samples on 6-bit integers (with counts up to 31) and on 15 floating values that include NaN, both
infinities and both zeros: 114 million checks, no failure (`out/numeric/final/facts.mjs`). The same
guard rule without the no-wrap condition fails 96,277 times. `out/numeric/spec/check.mjs` checked
`+ - * / % & | ^`. Joins, loops, invalidation and 64-bit floating rounding have no test yet; step 5
of the migration adds them.

### 12.5 The ring rule

`+ - * & | ^ ~`, unary `-`, and `<<` by a constant give the same low bits whether or not
intermediate results wrap. Take an expression built only from these operators and
parentheses, with every operation in a type at least as wide as the destination `D`. Let `E`
be the exact interval of the whole expression computed **without** wrapping. If `E` lies in
`range(D)`, the stored value is the exact mathematical value. Then neither the conversion nor
the mixed operands inside the expression warn.

```ts
const word: u32 = (b3 << 24) | (b2 << 16) | (b1 << 8) | b0;   // u8 parts: 0..2^32-1, silent
```

Also, an expression that contains only `& | ^ ~` does not warn when it is stored in an
unsigned `D`, each of its leaves fits `D`, and every operation is at least as wide as `D`:
`const m: u8 = ~flags & mask`, `const all: u32 = ~0`. The width condition matters:
`const m: u64 = ~b` with a `u8` `b` stores a 64-bit value with the upper bits set, so it gives
98103. Write `~u64(b)`.

Both rules also apply to constant expressions: `const READY: u32 = 1 << 31` is exactly 2^31.

### 12.6 When a conversion is silent

| Conversion | Silent if |
|---|---|
| integer to integer | the fact lies in `range(D)`, or the ring rule applies |
| integer to `f32`, `f64` | the absolute value is at most `2^24`, `2^53`; or it is so after division by a power of two that divides the factor; or the SDK declares a checked range for the destination that lies inside these limits (`Progress.value`, 0..100) |
| `f64` to `f32` | `single` |
| float to integer | `integral`, inside `range(D)`, and either not `mayNaN`, or the interval contains 0 |
| signed operand in unsigned arithmetic | `lo >= 0`, or the ring rule applies to the enclosing expression |

*NaN.* A clamp proves the range of every value except NaN, which converts to 0
([5.1](#51-results)). If the proven interval contains 0, the stored value always lies in the range
that the code asked for, and the conversion is silent: guideline 4 wants proofs to count, and a
clamp is one. `Math.min(100, Math.max(0, Math.round(f)))` is silent. A clamp to `10..20` warns
(98107), because NaN would store 0.

```ts
function convert(value: i32): u8 {
	if (value >= 0 && value <= 255) return value;      // silent
	return 0;
}
let mask: u8 = 0;
for (let bit = 0; bit < 8; bit++) mask |= 1 << bit;    // silent
const low: u8 = word & 0xFF;                           // silent
const digit: u8 = n % 10;                              // silent for n: u32; n: int warns (98101)
const percent: u8 = Math.min(100, Math.max(0, level)); // silent for an integer level
const count: u32 = list.length;                        // silent
function scale(value: f32): u8 {
	if (value >= 0 && value <= 255) return value;      // 98106: the fraction is still lost
	return 0;
}
```

## 13. Text

| | |
|---|---|
| Guideline | 6 (exact 64-bit values), 8 (simulator and firmware agree). |
| C++ | `std::to_chars` writes the shortest text that reads back ([charconv.to.chars]/2). Pitfall: streams and `printf` round to six digits by default (k). |
| Today | Digits are the shortest, but the layout is Rust's: `1e21` prints 22 digits, and `1e-7` prints as `0.0000001` (`runtime/src/lib.rs:404`, `runtime/src/primitives.rs:118`). |
| Rule | Shortest digits of the value's own kind, in ECMAScript layout. |
| Reason | TypeScript developers know this layout, and the Node comparison tests need no exception for it. |

1. **Integers** print all decimal digits, with `-` if negative. A `u8` prints as a number.
2. **Floats** print the shortest decimal that reads back to the same value of their own
   kind: `f32(0.1)` prints `0.1`. Plain decimals are used for `1e-6 <= |x| < 1e21`, otherwise
   an exponent with a sign (`1e+21`, `1e-7`). There is no trailing `.0`. The other texts are
   `NaN`, `Infinity`, `-Infinity`, and `0` for `-0.0`.
3. `String(x)`, templates, `+` with a string, `join`, JSX text and `console.log` use these
   rules.
4. The compiler must format an `f32` as an `f32`. Converting it to `f64` first would print
   `0.10000000149011612`.
5. **Reading.** `f32(text)` and `f32.parse(text)` round once. `parseFloat` and `Number(text)`
   return `f64`. `parseInt(text, radix?)` returns `f64`, because it can return NaN and large
   values. New code should use `int.parse`, which returns `int | undefined`.

## 14. JSON

| | |
|---|---|
| Guideline | 6 (exact 64-bit values), 9 (type by purpose). |
| C++ | Nothing in the standard library; libraries store `double` or choose a type per token (k). |
| Today | Untyped parsing gives binary64. Typed decoding already reads declared kinds exactly (`runtime/src/typed/decode.rs:1354-1406`). |
| Rule | Declared types decide. A value that does not fit is a decode error, not a conversion. |
| Reason | JSON is external input, which AGENTS.md requires to be validated. |

1. `JSON.parse<T>` and `@silicts/json` decode each number directly to its declared kind. An
   integer kind accepts a token whose exact value is an integer in range (`12`, `2.0`,
   `1e3`); everything else is the existing decode error. `f32` and `f64` round once from the
   text; a token that would become an infinity is an error.
2. Numbers in `JsonValue` are `f64`. An integer token that `f64` cannot hold exactly, such as
   `9007199254740993`, is a decode error that names the fix: a typed schema with `i64` or `u64`, or
   a string. A fraction such as `0.1` is rounded once, as every decimal literal is.
3. `JSON.stringify` writes integers exactly and floats as in [section 13](#13-text). NaN and
   infinities are written as `null`.
4. Decoding gives no numeric warnings, because it never changes an integer silently.

## 15. Dates, clocks and timers

| | |
|---|---|
| Guideline | 6 and 9. |
| C++ | `std::chrono` counts are wide signed integers (k). Pitfall: 32-bit seconds or microseconds overflow. |
| Today | All values are binary64 (opcodes 48 to 53), so every clock read and difference uses software floating point on the board. |
| Rule | Counts are `i64`. `f64` only where a value can be NaN. |
| Reason | A 64-bit integer subtraction is a few instructions. A `u32` of microseconds would wrap after 71.6 minutes. |

| API | Type |
|---|---|
| `Date.now()` | `i64` milliseconds |
| `timer.getMicroseconds()` | `i64` microseconds |
| `date.getTime()`, `valueOf()`, `Date.parse()`, `Date.UTC()` | `f64`; NaN means an invalid date |
| `new Date(value)` | any numeric kind; converts to `f64` |
| `getUTCFullYear()` to `getUTCMilliseconds()`, `getTimezoneOffset()` | `int`; fatal for an invalid date, and the message names `getTime()` as the test |
| delays of `setTimeout` and `setInterval`, SDK timeouts | `int` milliseconds |
| timer identifiers | `u32` |
| time argument of `requestAnimationFrame` callbacks | `f64` milliseconds |

`Date.now() - start` is an `i64`. Storing it in an `int` warns (98101) unless the code limits
it, because 2^31 ms is 24.8 days.

## 16. Lengths, indexes and iteration

| | |
|---|---|
| Guideline | 3 (array elements), 7 (loops without redundant checks). |
| C++ | `size()` is unsigned. Pitfall: `i < v.size() - 1` with an empty vector. C++20 added the signed `std::ssize` ([iterator.range]/18), and Core Guidelines ES.107 advises against unsigned subscripts. |
| Today | Lengths and indexes are binary64 at the language level. |
| Rule | `int` for lengths and for produced indexes. |
| Reason | No container is longer than 1 MiB, so `i32` always suffices, and `length - 1` cannot wrap. |

1. `length`, `byteLength`, `byteOffset`, `size`, and the results of `indexOf`, `findIndex`,
   `search` and `push`, and the index parameter of callbacks, are `int`.
2. An index expression may have any integer type and is **not** converted. The bounds check
   uses its mathematical value, so a `u64` index of `2^32` is out of range and does not
   select element 0. No warning applies.
3. A float index converts like an `int` argument. 98121 warns unless it is proven integral
   and not NaN.
4. `a[i]` outside `0 .. length - 1` is fatal, as today. `a.at(i)` accepts negative indexes and
   returns `undefined` outside.
5. `for...of` gives the element type. `keys()` and `entries()` give `int` indexes. `for...in`
   gives strings.
6. `charCodeAt(i)` returns a `u16` and is fatal outside the string, because a `u16` cannot
   express JavaScript's NaN.

## 17. Typed arrays, DataView, Buffer and PackedArray

| | |
|---|---|
| Guideline | 3, 6, 7. |
| C++ | A store to a `uint8_t` element converts like any assignment. |
| Today | Typed arrays store with JavaScript's conversions (`runtime/src/buffers.rs:1200-1318`). `PackedArray` stores are checked and fatal. |
| Rule | Loads give the element's kind. Stores convert by [5.1](#51-results). |
| Reason | Guideline 3: conversions "must work consistently" for array elements. |

| Container | Element type |
|---|---|
| `Int8Array` to `Uint32Array` | `i8` to `u32` |
| `Uint8ClampedArray` | `u8` |
| `Float32Array`, `Float64Array` | `f32`, `f64` |
| `PackedArray<T>` | `T` |
| `Buffer`, `SerialBuffer` | `u8` |

1. Integer stores keep the low bits. For integer values this equals JavaScript.
2. A float stored in an integer element saturates. JavaScript would wrap: `300.7` stored in a
   `Uint8Array` gives 255 here and 44 in JavaScript. `u8.wrap(x)` gives the JavaScript
   result. 98106 marks these stores.
3. `Uint8ClampedArray` limits integers to `0..255`, and rounds floats to the nearest integer,
   ties to even, as in JavaScript. No warning applies, because the type says so.
4. `PackedArray` stores follow rules 1 and 2 and are no longer checked. `list[i] = u8(x)`
   keeps the check.
5. `DataView.getInt16(…)` returns an `i16`, and so on; `setInt16` takes an `i16`.
   `Buffer.readUInt32LE` returns a `u32`, and the 64-bit methods `u64` and `i64`. Offsets are
   `int`. An access outside the view is fatal, as today.
6. Views use the target's little-endian order. `DataView` methods default to big-endian, as in
   JavaScript.
7. Whole-array copies (`new Uint8Array(list)`, `set`) convert each element; 98122 covers
   them.

## 18. BigInt

`bigint` is not a machine type and does not take part in section 4. This is today's rule.

1. Arithmetic between a `bigint` and a numeric kind is error 98023. Convert with `BigInt(x)`
   or `i64(big)`.
2. `BigInt(x)` is exact for an integer. A float must be integral; otherwise it is fatal.
3. `T(big)`, `T.wrap(big)`, `T.saturate(big)` and `T.tryFrom(big)` follow
   [section 6](#6-explicit-conversions). `f64(big)` and `f32(big)` round once.
4. Ordering and `==` between a `bigint` and a number compare the exact values. `===` between
   them is error 98023, because it would always be false.
5. `BigInt.asIntN` and `BigInt.asUintN` take an `int` width.

## 19. Plain JavaScript files

| | |
|---|---|
| Guideline | Removes `number` from application code; does not mention JavaScript libraries. |
| C++ | Not applicable; the nearest case is calling C code with its own types. |
| Today | `.js` sources compile with ordinary `number` semantics. |
| Rule | In a `.js`, `.mjs` or `.cjs` file every number is an `f64` with ECMAScript operators. |
| Reason | Library code depends on fractions from `x / 2` and on `x \| 0`. Reading it as `int` code would break it silently. |

1. The dialect is decided per file. Inside such a file, literals are `f64`, `/` is a binary64
   division, and bitwise operators convert with `ToInt32`. Warnings 98101 to 98123 are not
   reported there.
2. A typed-array load gives an `f64` there, and a store uses JavaScript's conversion.
3. At a call between the dialects, values convert by section 5. A TypeScript `int` becomes an
   `f64` exactly. An `f64` result that is stored in an `int` warns in the TypeScript file. An
   `i64` argument warns (98108) if it is not proven within 2^53.
4. A JavaScript array of numbers is `f64[]`, which is not assignable to `int[]` (98019).
5. In JSDoc comments and in `.d.ts` files inside `node_modules`, `number` means `f64`. These
   are the only places where the word is accepted.
6. The compiler may still use integer instructions there where a proof allows it, as today.

## 20. Threads

`Shared<T>`, queues, signals, frozen blocks, worker arguments and results copy the kind and
all bits, including `-0.0` and 64-bit integers. This is today's rule. Nothing converts between
threads, and `T` must match exactly (98019). A value converts before the transfer, at the
call, like every argument. All threads of one package have the same `usize` width.

## 21. Native bindings

| | |
|---|---|
| C++ | The caller converts each argument to the parameter type. |
| Today | ABI2 carries each primitive kind. Where a binding says `number`, a native kind must convert without loss (`lossless_number`, `runtime/src/primitives.rs:80`). |
| Rule | A binding declares a kind for every parameter and result. Arguments convert at the call. |
| Reason | The call then needs no run-time kind test. |

1. `bind` maps C types by width: `uint8_t` to `u8`, `int` to `int`, `long long` to `i64`,
   `size_t` to `usize`, `float` to `f32`, `double` to `f64`, `bool` to `boolean`.
2. ABI2 transfers exact kinds. ABI1 transfers binary64, so its declarations say `f64`, and an
   `i64` or `u64` argument warns (98108) unless it is proven exact.
3. A function that validates a range must take a type that can hold an invalid value. A port
   parameter is an `int` that the SDK checks with a catchable error; a port that the platform
   produces is a `u16`.
4. Pins, ports of controllers and similar compile-time arguments are `u8` and are checked at
   build time.

## 22. Debug output

1. `console.log(x)` prints the value as in [section 13](#13-text), without its kind.
2. Fatal messages, `--typed-debug`, `--inspect` and debug information show the value and the
   source type name: `level = 255 (u8)`.
3. Editor hover shows the inferred type (`let count: int`). For a constant it shows the value
   and the default type (`const LIMIT: 3000000000 (i64)`).

## 23. What each component must guarantee

| Component | Must |
|---|---|
| **Checker** | Implement sections 2 to 5, 11 and 12 in one shared module. Give every expression one kind. Give the same diagnostics to the command line and to the editor. Never let an assertion decide a kind. |
| **Lowering** | Emit every conversion explicitly. The operands of a typed IR operation have one kind. Evaluate operands, conversions and traps in source order. |
| **Constant folding** | Be bit-identical to evaluation at run time. Fold only correctly rounded operations. |
| **Package** (UVM39) | Store constants with their kind and exact bits. `f64` uses the existing Number representation; kind 10 exists only as a storage element kind. |
| **Verifier** (`compiler/types.mjs` and `runtime/src/typed/verify.rs`) | Derive the kind of every register independently, for every instruction and exceptional path. Reject an operation whose operands have different kinds, and the generic `ADD` to `MOD`, `LT` and `LE` with a native kind. Accept the generic `EQ` on dynamic registers, which generic code needs ([5.5](#55-generic-code)). Accept no range claim from the package. |
| **Interpreter** | Compute sections 5 to 10 exactly. It is the reference for results, trap positions and `metrics.instructions`. |
| **AOT compiler** | Give the same results, trap positions and charges as the interpreter. Remove a check only with a proof that it derived from verified IR. Use `nsw` and `nuw` only with such a proof. Prevent contraction. Use no generic numeric helper for a typed scalar operation. |
| **Firmware** | Contain no numeric type dispatch for typed values. Link double-precision helpers only if reachable code uses `f64`. |
| **Simulator** | Use the pointer width of the compiled target and the same portable math functions. |
| **Editor plugin** | Run the same checker on the entry graph and target of [11.4](#114-configuration). Show machine types in hovers and completions. Plain `tsc` cannot replace it: the declarations let every numeric kind convert, so only the checker reports `u8[]` to `i32[]` and lossy conversions. |

The same source must therefore give the same output, traps and warnings everywhere. The only
permitted difference is the NaN payload ([section 9](#9-floating-point), rule 5).

The AOT compiler may remove these checks. It derives the facts of section 12 again, and adds
relations between a counter and a length.

| Check | Proof that removes it |
|---|---|
| bounds check | `0 <= i < length(a)`, with `a` and its length unchanged since the test |
| zero divisor, divisor -1 | the fact of the divisor excludes the value |
| checked conversion | the fact of the input lies in the range |
| saturation of a float conversion | the input is not NaN and lies in the range |
| kind check of an element or field | the verified storage kind |
| checkpoint on each back edge | an inner block with at most 256 charged instructions |

## 24. Worked example: the loop of guideline 7

```ts
function total(buffer: Uint8Array): u32 {
	let sum: u32 = 0;
	for (let i = 0; i < buffer.length; i++) sum += buffer[i];
	return sum;
}
```

### 24.1 Source types

| Expression | Type | Rule |
|---|---|---|
| `sum` | `u32` | annotation |
| its initializer `0` | constant, fits `u32` | 2.4 |
| `i` | `int` | 3.2: the constant 0, and only `i++` |
| `buffer.length` | `int` with the fact `0..1048576` | 16, 12.1 |
| `i < buffer.length` | `i32` compared with `i32` | 8.1 |
| `buffer[i]` | `u8` | 17 |
| `sum + buffer[i]` | `u32` | 4.2 |
| `i++` | `i32` addition | 5.3 |

There are no warnings. The element is never negative, so 98105 does not apply. The addition
wraps by definition in the declared type of `sum`. `i` is in `0..1048575` in the body, so
`i + 1` cannot overflow.

### 24.2 Typed IR

The loop after N1, in UVM39 notation (names of the new operations are illustrative):

```text
 5  POLL
 6  length               len : I32  <- buffer : Uint8Array
 7  lt i32               t   : BOOL <- i, len
 8  JUMP_FALSE t -> exit
 9  load                 e   : U8   <- buffer, i          ; fatal if outside
10  convert u32          w   : U32  <- e                  ; exact
11  add u32              sum : U32  <- sum, w             ; wraps
12  CONST 1              one : I32
13  add i32              i   : I32  <- i, one
14  JUMP -> 5
```

This is 10 charged instructions per iteration (13 if three register copies remain (est.)).
Today's UVM38 package has 21: length and element come from `BUFFER_OP` with a dynamic result,
the index is a binary64 Number, and the element passes through `UNBOX NUMBER` and two checked
conversions (`out/numeric/spec/loop/dump.mjs` prints it).

### 24.3 Proofs, and the check that each removes

| # | Proof | From | Removes |
|---|---|---|---|
| P1 | `buffer` is a `Uint8Array` | the declared type and the verified signature | kind check, dynamic dispatch |
| P2 | the loop writes no view or buffer and calls nothing | the effects of the body | reading data pointer and length again; flushing locals to the frame |
| P3 | the length is constant in the loop and at most 2^20 | P2, and a backing store of fixed length | the length helper per iteration |
| P4 | `i >= 0` | starts at 0, only `+ 1`, and P6 | the lower bounds check |
| P5 | `i < length` | the loop condition dominates the load, and P2 | the upper bounds check |
| P6 | `i + 1` does not overflow | P3 and P5 | nothing; it allows a pointer as induction variable |
| P7 | `u8` to `u32` is exact | the types | the conversion check; the load already extends with zeros |
| P8 | the sum needs no check | wrapping is defined | an overflow check |
| P9 | the body cannot trap, has no effect and cannot reenter | P1 to P8 | storing the program position |
| P10 | the number of iterations is known before the loop | P3, P4, P6 | the checkpoint per iteration; one per block of at most 256 charged instructions stays |

### 24.4 Machine code

The reference is the **best** optimized C++ with the same types (`uint32_t`, `int`,
`const uint8_t*`), not one compiler. Static output at `-O2` (`out/numeric/final/l-*.s`):

| Compiler | 1,024 elements (guideline 7) | `n` elements |
|---|---|---|
| GCC 14.2, which ESP-IDF uses for C and C++ | hardware loop, 3 instructions per byte | 5 |
| Espressif Clang 20.1.1, default | 5 | 5 |
| Espressif Clang 20.1.1, `-mllvm -disable-xtensa-hwloops=false` | hardware loop, 4 | hardware loop, 3 |

```text
	loop   a9, end             ; GCC 14.2: zero-overhead loop, 3 instructions per byte
	l8ui   a10, a8, 0
	addi.n a8, a8, 1
	add.n  a2, a2, a10
end:
```

SilicTS after N1, NG5 and NG7 as they are designed today, compiled from a C model of the planned
code: a `{word, length, data}` view header that is read once, and an inner block between
checkpoints (`out/numeric/spec/loop/target.s`).

```text
	; before the loop: load data and length, test length > 0
block:	; end = min(i + K, length)
loop:	add.n  a10, a8, a9
	l8ui   a10, a10, 0
	add.n  a2, a2, a10
	addi.n a9, a9, 1
	bne    a9, a11, loop       ; 5 instructions per byte
	; once per block: add the charges and call the checkpoint if 256 are pending
```

| Version | Cost per byte |
|---|---|
| Best C++ for the guideline's loop | 3 instructions, no branch |
| SilicTS, designs of today | 5 instructions, plus one checkpoint **call** per block of 19 to 25 bytes (256 divided by 13 or 10 charges) |
| SilicTS without blocks (countdown in the loop) | 7 instructions |
| C++ with a `double` counter and sum | 6 library calls |
| SilicTS today (UVM38, AOT ABI v9, from generated code) | 7 calls: 5 runtime helpers, `__fixunsdfsi`, `__floatunsidf` |

The checkpoint call costs about 60 cycles in the cost model of NG3, so a block of 19 to 25 bytes
pays about 2.4 to 3.2 cycles per byte for it, close to the whole C++ loop (about 3 to 4 cycles per
byte, est.). The two extra instructions and the taken branch, which costs about two more cycles (k),
come on top. Altogether the designs of today would reach two to four times the time of the best C++
(est.), although they execute the same five instructions as Clang's default loop. Reaching C++ needs
two more pieces of work, and `migration.md` (step 11c) assigns them:

1. **An inline checkpoint test.** On fixed firmware a checkpoint stores the position and reads the
   stop flags (`runtime/src/execution.rs:200-236`). Generated code can read one flag word itself and
   call the runtime only if it is set. Cancellation and watchdog are still observed at the same
   places.
2. **Hardware loops** for inner blocks without calls. The option exists and is off by default in
   Espressif Clang; the reason is not known, so nested loops, interrupts and calls in the body must be
   tested before it is used. GCC already emits such loops for ESP-IDF's own code.

What each stage contributes: N1 removes the double conversions, the unbox and the checked
conversion (P4 to P8). NG5's view header and NG7's direct loads remove the helpers (P1 to P3,
P9). Blocks with a bound `i < x.length` on native `int` counters remove the checkpoint per
iteration (P10); NG3 plans blocks only for the counted loops that NG1 copies, so step 11c adds them
here. N1 alone does not reach the C++ code, and its gate in `migration.md` says so.

With `const buffer = new Uint8Array(1024)` in the same function, as in the guideline, the
length is the constant 1024 and the loop needs no entry test.

## 25. Errors

| Code | Trigger |
|---|---|
| 98016 | no unambiguous numeric type ([3.3](#33-when-98016-is-reported)) |
| 98017 | the type `number` in TypeScript source |
| 98018 | a constant that has no default type, or is above 2^256 |
| 98019 | containers, promises or stored objects whose numeric element or field types differ |
| 98020 | a stored function value, an override or an interface implementation whose numeric parameter or result types differ ([5.4](#54-where-types-must-match-exactly)) |
| 98021 | a union with more than one numeric type |
| 98022 | an operator or function for integers applied to a float |
| 98023 | arithmetic or `===` between a `bigint` and a number |
| 98024 | `as` or `satisfies` between different numeric types |
| 98025 | a constant integer division by zero |
| 98026 | arithmetic, ordering or implicit conversion of a value whose type is a type parameter ([5.5](#55-generic-code)) |
| 98027 | invalid numeric project configuration |
| 98028 | indirect primitive conversion, including a computed namespace receiver. Use a direct call such as `u8.wrap(x)`. |

Codes 98001 to 98016 exist (`compiler/sound.mjs:9-13`). 98017 to 98028 and 98101 to 98123 are
new. No error is reported for an implicit conversion between two numeric values.

## Appendix A. Reference algorithms

### A.1 Usual arithmetic conversions

This code produced the tables of 4.2 and the C++ checks. Aliases `int` and `uint` are replaced
by `i32` and `u32` first.

```js
const KINDS = { i8: [8, 1], u8: [8, 0], i16: [16, 1], u16: [16, 0],
	i32: [32, 1], u32: [32, 0], i64: [64, 1], u64: [64, 0] };
const layout = (n, pointer) => n === 'isize' ? [pointer, 1] : n === 'usize' ? [pointer, 0] : KINDS[n];
const promote = n => ['i8', 'u8', 'i16', 'u16'].includes(n) ? 'i32' : n;
function usual(a, b, pointer) {
	if (a === 'f64' || b === 'f64') return 'f64';
	if (a === 'f32' || b === 'f32') return 'f32';
	a = promote(a); b = promote(b);
	if (a === b) return a;
	const [wa, sa] = layout(a, pointer), [wb, sb] = layout(b, pointer);
	if (wa === wb && sa === sb) {                      // one representation, two names
		const sized = a.endsWith('size') ? a : b, fixed = sized === a ? b : a;
		return pointer === 32 ? sized : fixed;
	}
	if (sa === sb) return wa > wb ? a : b;
	const [u, wu, s, ws] = sa ? [b, wb, a, wa] : [a, wa, b, wb];
	return wu >= ws ? u : s;
}
```

### A.2 Implicit conversion

```text
convert(x: S, D):
  if S = D                      return x
  if S integer, D integer       return wrap(x, D)
  if S integer, D = f32 / f64   return round32(x) / round64(x)
  if S float,   D = f64         return x
  if S float,   D = f32         return round32(x)
  // float to integer
  if x is NaN                   return 0
  if x = +Infinity / -Infinity  return MAX(D) / MIN(D)
  return clamp(trunc0(x), D)
```

### A.3 Types of unannotated bindings

```text
integerBinding(x, pointer width):
  fits = [value of the initializer]; atLeast = []
  wide = the initializer fits neither i32 nor u32;  unsigned = false
  for each write w to x:
    if w is self-referencing:
      unsigned = unsigned or the path goes through >>>
      for each leaf e:
        if e is integral by form:                        continue
        if e is a float, or a constant with a fraction:  error 98016
        atLeast += e is a constant ? default type of e : promoted type of e
    else if w is a constant:
      if it has a fraction or is not finite:             error 98016
      fits += value of w
    else if w is integral by form:                       continue
    else if the type of w is a float:                    error 98016
    else fits += MIN(type of w), MAX(type of w)
    wide = wide or w, or a leaf of w, is a 64-bit typed value or a constant outside i32 and u32
  for T in i32, u32, i64, u64:
    if every v in fits lies in range(T) and T >= every t in atLeast in ladder order
       and (T is unsigned or "unsigned" is false)
       and (T has 32 bits or wide or x is never an operand of a bitwise or shift operator):
         return T, or the name usize / isize if one of that representation was collected
  error 98016

floatingBinding(x):
  result = open
  for each write w to x, for each leaf of w if it is self-referencing, otherwise w itself:
    if it is a constant or an integer: continue
    result = max(result, its type)            // open < f32 < f64
  return result

solve:
  integer bindings start with the default type of the initializer, floating ones with open
  repeat: compute every binding again from the current types, until nothing changes
  every floating binding that is still open defaults to f32, then repeat until stable
  run integerBinding for 32-bit and 64-bit pointers; different names are error 98016
```

In an operation with an *open* operand, the result is the other operand's floating type, or open
if the other operand is a constant or an integer. Types only move up (`i32` to `u64`, open to
`f64`), so the repetition ends, and the result does not depend on the order.

## Appendix B. Lead decisions changed or refined

| # | Lead decision | Here | Evidence |
|---|---|---|---|
| B1 | A whole literal too large for `int` takes the first of `i32`, `i64` | Unchanged for decimal literals. Hex, binary and octal literals take the first of `i32`, `u32`, `i64`, `u64`. | The decision cites the C++ literal rule, and [lex.icon] Table 8 makes this difference. With `i64`, a mask such as `0xEDB88320` would turn a CRC loop into 64-bit code. |
| B2 | Open: overflow inside constant expressions | Exact; the result then takes the literal rule. This also holds for unsigned literals, where C++ has a defined, different result: `0xFFFFFFFF + 1` is 4294967296 here and 0 in C++. | Signed overflow is undefined in C++, and Clang only warns ("overflow in expression; result is 1410065408"), so for `int` there is no C++ result to keep. Go evaluates constants exactly. `30 * 24 * 3600 * 1000` is 2,592,000,000. For unsigned literals, one rule for all constants is worth more than a wrapped constant that nobody wants. |
| B3 | Mixed whole and fractional writes ask for an annotation "as error 98016 does today" | Only if the **initializer is whole** and a write can have a fraction. `flag ? 10 : 10.5` and `let x = 0.5; x = 1` are `f32`, and `let w = 0; w = Math.floor(a * b)` is `int`, without an error. 98016 is new for a 32-bit hash that no 32-bit type holds (3.2) and for a type that depends on the pointer width. | Nothing is lost in the first cases, and C++ gives `double` ([expr.cond]/7.2). Guideline 2 asks for an annotation only if the type is *genuinely* ambiguous. In the new cases a silent choice gives wrong checksums (`out/numeric/final/infer-test.mjs`) or a program that compiles for one target only. |
| B4 | Implicit narrowing warns unless proven safe | **Unchanged.** An earlier draft made `level += 10` on a `u8` silent by default. It now warns by default, with its own code (98119, or 98104 for an inferred type) so that a project can switch it off. | Guidelines 3 and 4 name these conversions and ask for a default warning. The C++ precedent (GCC's `-Warith-conversion`, a silent Clang) justifies a separate code, not silence. The examples have four such places. |
| B5 | Open: type of a fractional constant next to an `f32` or an integer | Choose `f32` for an untyped floating expression unless its destination explicitly requests `f64`. Existing typed floats retain their widths. All integer widths follow the same rule. | TypeScript has no `f` suffix, and guideline 2 asks for contextual typing. `f * 0.1` is one instruction in `f32` and three library calls through double; `x + 14.5` with an `int` `x` is two against three library calls. |
| B6 | Lengths and indexes are `int` | Lengths unchanged. An index expression keeps its own integer type and is compared by value. | If a `u64` index were converted to `int` first, `2^32` would select element 0. |
| B7 | Explicit `u8(x)` checked; separate wrap, truncate, saturate | Unchanged. Adds `tryFrom`, `parse`, `MIN`, `MAX`. `trunc` means "drop the fraction", `wrap` means "keep the low bits". | Swift's `truncatingIfNeeded` drops high bits, so the word "truncate" alone is ambiguous and is defined here. |

| B8 | Open: a float that may be NaN but is otherwise proven in range | Silent if the proven interval contains 0, the value that NaN becomes ([12.6](#126-when-a-conversion-is-silent)). | The requirements name clamps as a proof. With 0 inside the clamp, the stored value always satisfies it. |

No other lead decision is changed. These consequences follow from the decisions and are easy
to miss:

- float stores into integer typed arrays saturate and so differ from JavaScript (17);
- `PackedArray` stores are no longer checked (17);
- `~u8(0)` becomes -1, and `u8(1) << u8(8)` becomes 256 (7.3, 7.4);
- an assignment expression has the stored value (5.2);
- calendar getters and `charCodeAt` are fatal where they returned NaN (15, 16);
- `const x: f32 = n * 0.1` and `const x = n * 0.1` compute in different types (2.5);
- `bytes.includes(300)` is false, but `set.has(300)` on a `Set<u8>` looks up 44 and warns (8).

## Appendix C. Sources

Checked online for this study (2026-12-15):

- ISO C++ working draft (eel.is/c++draft): [lex.icon]/3-5 with Table 8, [basic.fundamental]/1-4,
  [conv.prom]/2 and 7, [conv.integral]/3, [conv.fpint]/1-2, [conv.double], [expr.arith.conv]/1,
  [expr.pre]/4 and 6, [expr.unary.op]/8 and 10, [expr.mul]/4, [expr.shift]/1-3, [expr.rel]/3,
  [expr.spaceship]/4, [expr.cond]/5-7, [expr.assign]/3 and 6, [dcl.init.list]/7,
  [numeric.sat.cast], [utility.intcmp], [charconv.to.chars]/2, [iterator.range]/18.
- GCC manual, Warning Options: `-Wconversion`, `-Wsign-conversion`, `-Warith-conversion`,
  `-Wdouble-promotion`.
- clang-tidy: `bugprone-implicit-widening-of-multiplication-result`.
- C++ Core Guidelines: ES.46, ES.100 to ES.107.
- The Rust Reference (numeric casts), the Go specification (constants, conversions), the Swift
  book and SE-0104, the Zig language reference.
- C# reference, "Bitwise and shift operators"; Java SE 21 language specification, 15.19.
- MDN, `Number.prototype.toString` (exponent thresholds).
- QEMU, `tests/tcg/xtensa/test_fp0_conv.S` (results of `trunc.s`, `floor.s`, `ceil.s`, `round.s`
  and `utrunc.s` for NaN, infinities and values out of range).
- TypeScript wiki, "Writing a Language Service Plugin" (in VS Code, a plugin from `tsconfig.json`
  needs the workspace version of TypeScript or an extension that provides it).

Compiler measurements: Clang 20.1.8 (host), Espressif Clang 20.1.1
(`--target=xtensa-esp-elf -mcpu=esp32s3 -O2`) and Espressif GCC 14.2 (`-O2`), with files under
`out/numeric/spec/` and `out/numeric/final/`. Instruction counts are static counts from generated
assembly, not board measurements.

From knowledge, not checked online: every statement marked (k).
