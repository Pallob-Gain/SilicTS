<!-- SilicTS planning document. Project license not selected. -->

# Stage N1: machine numeric types instead of `number`

**State (2026-12-15).** Designed and reviewed, not implemented. No code exists yet.

The user's binding requirements are in [native-numeric-types.md](../native-numeric-types.md). These documents turn them
into an implementation:

1. [spec.md](spec.md): the normative rules, the future `docs/numeric-types.md`.
2. [migration.md](migration.md): the steps in landing order with files, tests, gates and risks.
3. [decisions.md](decisions.md): every choice the guideline leaves open, with the reason, and the review findings.
4. [waves.md](waves.md): how N1 fits with NG3 to NG7, and what it makes unnecessary.

Two independent reviews gave 40 findings; 39 were accepted and applied. Small models and C++ compilers checked the
conversion table and the range rules. Nothing was tested in the SilicTS compiler or on a board. References to `out/`
name local scratch that is not committed.

## Corrections to apply before the steps start

They come from the reconciliation with wave 2 and take precedence over `spec.md` and `migration.md`.

1. **Decide the slot encoding before NG5-A, not before NG5-C** (migration O2, R7 and section 4). NG5-A creates the layout table
   and its fingerprint, and B1 implements them.
   - One tag per kind turns one enum variant into ten, across 203 places in 37 Rust files.
   - **Recommendation:** keep one tag and put the kind in the byte after it. Generated code can then test both with one 16-bit
     load. Either make `Primitive` byte-aligned, so that all 203 places keep their form, or use a variant with two fields.
   - Today's comment wants two word accesses for the payload (`runtime/src/primitives.rs:5-8`). NG5-A must compile both forms
     for Xtensa and take one that still does that.
   - In both cases correct the sentence in `ng5.md` section 4.6. Tags 1 to 5 equal the `Rep` codes, tag 6 is a native kind with
     `Rep` = 5 + kind, and Buffers are not `Rep` codes.
2. **Step 2's gate is wrong as written.** Packages that already use `f64` change when `f64` becomes an alias of Number
   ([waves.md](waves.md), section 2.2). Keep the helper byte-identical and put the alias behind the internal switch. Run the "rename `number` to `f64`"
   check with the switch on.
3. **Step 8 needs two rule sets until the flip.** Its typed lengths and its ban on native operands for generic `ADD` would
   reject sources that still use `number`. Compiler and verifier select the rules by package version, 38 or 39. Step 13 removes
   the 38 rules.
4. **NaN payloads: spec and decision D3 disagree.** Spec S9 says that the sign and payload of a NaN are unspecified
   (`spec.md:820`) and asks for a multiplication in place of an `f32` division by a constant power of two. The
   brief's S12 fences constant `f32` divisors, because D3 makes the NaN payload tests a condition.
   - Keep the fences in wave 2. Let its board session compare the NaN bits of `mul.s` with those of the division call.
   - If they agree, remove the divisor fence, and both rules hold.
   - If they differ, ask the user, because D3 is the user's decision.
5. **Steps 4 and 7 depend on each other.** The new checker runs against the generated SDK copy (migration section 2, point 2),
   which step 7 produces, but step 7 is listed after 4 and 5. Split it:
   - **7a:** the SDK copy, generated mechanically from the corrected classification. After step 3, before the gate of step 4.
   - **7b:** the purpose pass and the codemod for examples and tests. After step 5.
6. **Step 10 must not emit conversions between equal kinds** ([waves.md](waves.md), section 2.1).
7. **Step 11b's file list is incomplete.** Number tests also exist in `aot/src/seq.rs`, `aot/src/scalar/stack_pair.rs` and
   `aot/src/scalar/lookup.rs` (`:26`, `:124`, `:138-139`).
8. **Step 11c now also writes the blocks** that it expected from NG3.10B (about 1.25 agent-days more, est.).
9. **NG6's record section is UVM40.** `docs/plans/roadmap.md:54`, `docs/plans/NEXT.md:257` and
   `docs/plans/native-gap-analysis.md:688,1100-1116` still say UVM39.
