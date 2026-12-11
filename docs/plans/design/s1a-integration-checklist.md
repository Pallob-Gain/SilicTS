<!-- SilicTS planning document. Project license not selected. -->

# S1a integration checks (2026-12-11)

This supplements the approved design; it does not replace the staged roadmap. The goal remains direct native language operations, with runtime services limited to the kernel boundary.

## Prerequisites from the handoff review

- Stage P pruning must not use erased assertions or ordinary TypeScript annotations as runtime-value proofs.
- Smart downcasts require nonempty, complete flow evidence. Preserve non-class alternatives (primitive, plain object, Promise and external values), omitted arguments, uninitialized values and fallthrough returns. A pruning-oriented class list alone is not a cast proof.
- A common-member downcast must check member types and mutability on every possible receiver, not just names, and must not escape into unrestricted uses.
- Construction effect summaries must include base constructors and field initializers.

## Integration ownership

- Soundness: compiler/sound.mjs and effective SilicTS types, including numeric kinds through inference, generics and containers. TypeScript brands alone do not preserve that distinction.
- Standard library: sdk/lib/silicts.d.ts with no any, plus explicit trusted declaration identity. User-provided .d.ts files must not gain native or Promise trust.
- Option access: Array/string at() and buffer-result normalization using existing opcodes. Existing buffer selector 30 returns null out of range; new at() promises undefined.
- Integration: compiler/index.mjs and builtin discovery in buffers/collections/regexp, followed by SDK/example migration and focused rejection/acceptance tests.

## Keep the stage boundaries accurate

- S1a rejects unsafe source but does not yet remove AOT guards. S1b provides typed IR, verification and panic/Option operations; subsequent native lowering may rely on those proofs.
- Static-field-only spread remains an open user decision. Do not introduce that semantic change during S1a.
- Separate S1a rejection probes from S1b runtime-panic probes and valid acceptance cases.
- Compare unchanged accepted programs byte-for-byte. Explain intentional migration conversions separately; Number(...) and explicit numeric-kind conversions can change instructions.
- No new MCU runtime dispatch is justified by this work. Compile-time validation and analysis stay in build tools.

Board measurements are deferred while the user is away; compiler/AOT tests and firmware build verification remain available.
