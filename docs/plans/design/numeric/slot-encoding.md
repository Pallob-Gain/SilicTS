<!-- SilicTS planning document. Project license not selected. -->

# Numeric slots for ABI 10

Migration decision O2, 2026-12-16. This replaces the proposed primitive row and tag correspondence in NG5 section 4.6. The production ABI remains version 9 until the layout checks and matching runtime land.

Use one `#[repr(u8)]` variant `Primitive(u8, Bits)`, with `#[repr(C, packed(4))] struct Bits(u64)`. The slot starts with the discriminant 6 at byte 0, kind at byte 1, then padding. The payload starts at byte 4. This keeps the existing four-byte alignment promise and avoids changing the alignment of standalone arithmetic operands, including Promise and decoder values. Copy the packed field by value. Never construct a potentially misaligned Rust reference to its inner `u64`.

Only tags 1–5 coincide with their representation codes. For tag 6 the representation code is 5 + kind. Buffer, ArrayBuffer and ByteView tags 7–9 are separate from numeric representation codes. Check the tag before consuming a kind unless the independent verifier already proves the variant and definite assignment. Other variants and empty slots can have an uninitialized second byte.

## Reproduce

After an ESP32-S3 opt2 build run `node tools/probe-numeric-slot.mjs`. Optional arguments are the target dependency directory and ESP rustc executable, in that order. This compiles [two model enums](../../../../tests/fixtures/numeric-slot.rs) to assembly in memory. It uses the existing local Rust libraries and requires no hardware.

For ESP rustc 1.97.0-nightly (8ea53bcd7), both speed and size optimization produced the following results on xtensa-esp32s3-espidf.

| Model | Slot bytes, ordinary / wide | Payload read | Payload write |
| --- | --- | --- | --- |
| Byte-aligned struct with two explicit padding bytes | 16 / 24 | Two 32-bit loads at 4 and 8 | Two 32-bit stores at 4 and 8 |
| Separate kind and word-aligned bits | 16 / 24 | Two 32-bit loads at 4 and 8 | Two 32-bit stores at 4 and 8 |

The speed build merged the two read functions for each stride. It checked tag and kind with separate byte instructions. The two-field representation does not require writing explicit padding. The choice rests on alignment and maintenability. Neither a single combined tag check nor an improvement in elapsed time follows from this probe.

NG5-A must fingerprint stride, offsets and tag mapping for each target and feature selection. NG5-B1 must verify the actual runtime enum, including empty slots, with and without BigInt. These models alone cannot establish the runtime layout.
