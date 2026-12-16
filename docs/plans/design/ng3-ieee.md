# NG3.1 floating-point lowering

SilicTS generates ordinary LLVM arithmetic without fast-math flags. The language uses the default round-to-nearest environment with no observable floating-point exceptions. Removing `strictfp` allows LLVM to optimize code under that contract. Three compiler barriers protect observable results.

- Fence both inputs of binary32 addition and subtraction so a multiply still rounds before a following addition. The Xtensa backend can otherwise contract the operations. Fence binary32 divisors to preserve payload behavior when the reciprocal is exactly representable.
- Fence constant identity operands (signed zeros and unit values) in binary32 and binary64 arithmetic. Replacing multiplication by a unit value with a copy or a sign flip can change whether a signaling NaN is quieted. The compiler follows literals, moves and constant expressions when choosing these barriers. The analysis never replaces an operand or removes a check.
- Fence the result of binary32 widening. LLVM at O2 folded a binary32 → binary64 → binary32 round trip to the original signaling value. The interpreter quieted it. Keep the widening on both scalar and raw-buffer paths.

For exact binary64 power-of-two scaling on Xtensa, normal inputs with normal outputs use an exponent adjustment. Other inputs use a cold, non-inlined function in the same LLVM module so the optimizer cannot speculate software floating-point arithmetic onto the fast path. Each helper is emitted only when referenced. The firmware thread stack estimate includes the optional leaf frame.

[The bit-level fixture](../../../tests/kernel-trims-aot.test.mjs) compares packed arrays, records, conversions and buffer accesses against the interpreter at O0 and O2 and checks both legacy and budgeted execution. It inspects pinned Xtensa assembly for separate operations. These checks do not measure device timing. Keep the divisor barrier until a separate hardware comparison justifies a change.
