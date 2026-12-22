// SilicTS fixed-package v10 string reads. Project license not selected.
use super::{fast_status, Function, Kind, Operation};
use std::fmt::Write;

// The invocation lives for the entire function. Its registers may be rebound
// or reallocated at a helper boundary. Load both fields on the use side of
// every such boundary, including the GC poll. LLVM can merge adjacent loads.
// %uvm_slot is the target's selected stride (including optional BigInt).
pub(super) fn slot(out: &mut String, prefix: &str, register: usize, xtensa: bool) -> String {
    let align = if xtensa { 4 } else { 8 };
    writeln!(out, "  %{prefix}_slots_ptr = getelementptr %uvm_invocation, ptr %position, i32 0, i32 2
  %{prefix}_base_ptr = getelementptr %uvm_invocation, ptr %position, i32 0, i32 3
  %{prefix}_slots = load ptr, ptr %{prefix}_slots_ptr, align {align}
  %{prefix}_base = load i32, ptr %{prefix}_base_ptr, align 4
  %{prefix}_index = add i32 %{prefix}_base, {register}
  %{prefix}_slot = getelementptr %uvm_slot, ptr %{prefix}_slots, i32 %{prefix}_index").unwrap();
    format!("%{prefix}_slot")
}

/// Only after a verifier proof or a successful slot-tag guard. v10 specifies
/// one pointer-width of tag/padding, then the complete uvm_sref payload.
pub(super) fn sref(out: &mut String, prefix: &str, slot: &str, xtensa: bool) -> String {
    let offset = if xtensa { 4 } else { 8 };
    writeln!(out, "  %{prefix}_sref = getelementptr i8, ptr {slot}, i32 {offset}").unwrap();
    format!("%{prefix}_sref")
}

/// The operands of an equality whose slot tag is still unknown.
#[derive(Clone, Copy)]
pub(super) enum Guard { None, Left, Right, Both }

#[derive(Clone, Copy)]
pub(super) enum Read {
    Equal { left: usize, right: usize, guard: Guard },
    Length { input: usize, poll: bool, machine: bool },
}

// Inputs are checked for definite assignment and recomputed concrete
// representations by the package verifier. A dynamic argument may be e.g.
// an array, so SEQ_OP cannot use this rule solely on its numeric result.
pub(super) fn read(function: &Function, op: Operation) -> Option<Read> {
    let tag = |r: usize| function.verified_tags.get(r).copied().flatten();
    let machine = function.bindings.machine_numbers;
    match op {
        Operation::Value { opcode: 9, a, b, c } => {
            let guard = match (tag(b), tag(c)) {
                (Some(3), Some(3)) => Guard::None,
                (Some(3), None) => Guard::Right,
                (None, Some(3)) => Guard::Left,
                // Values read from arrays, fields and closures arrive
                // without a proof. Two tag loads select the same comparison.
                (None, None) if machine && tag(a) == Some(2) => Guard::Both,
                _ => return None,
            };
            Some(Read::Equal { left: b, right: c, guard })
        }
        Operation::Value { opcode: 55, b: 64, c, .. }
            if c >> 16 == 1 && tag(c & 0xffff) == Some(3) =>
            Some(Read::Length { input: c & 0xffff, poll: true, machine }),
        Operation::Value { opcode: 84, b, c: 0, .. } if tag(b) == Some(3) =>
            Some(Read::Length { input: b, poll: false, machine }),
        _ => None,
    }
}

impl Read {
    // The caller has already stored the fault PC, flushed any dirty inputs,
    // and charged this instruction. Nothing can suspend between the slot
    // reads and the prelude, which only borrows these immutable references.
    #[allow(clippy::too_many_arguments)]
    pub(super) fn emit(
        self, out: &mut String, pc: usize, dst: usize, kind: Kind, gc_hint: usize,
        xtensa: bool, next: &str,
    ) {
        match self {
            Self::Equal { left, right, guard } => {
                let x = format!("eq_l_{pc}");
                let y = format!("eq_r_{pc}");
                let a = slot(out, &x, left, xtensa);
                let b = slot(out, &y, right, xtensa);
                let dynamic = match guard {
                    Guard::None => None,
                    Guard::Left => Some(&a),
                    Guard::Right | Guard::Both => Some(&b),
                };
                if let Some(dynamic) = dynamic {
                    if matches!(guard, Guard::Both) {
                        writeln!(out, "  %eq_first_{pc} = load i8, ptr {a}, align 1
  %eq_text_{pc} = icmp eq i8 %eq_first_{pc}, 3
  br i1 %eq_text_{pc}, label %eq_second_{pc}, label %eq_other_{pc}
eq_second_{pc}:").unwrap();
                    }
                    writeln!(out, "  %eq_tag_{pc} = load i8, ptr {dynamic}, align 1
  %eq_string_{pc} = icmp eq i8 %eq_tag_{pc}, 3
  br i1 %eq_string_{pc}, label %eq_fast_{pc}, label %eq_other_{pc}
eq_other_{pc}:
  %eq_slow_{pc} = call i32 @uvm_aot_eq(ptr %ctx, i32 {dst}, i32 {left}, i32 {right})").unwrap();
                    let status = format!("eq_slow_{pc}");
                    if kind == Kind::Bool {
                        let done = format!("eq_reload_{pc}");
                        fast_status(out, &status, &status, &done);
                        // A successful EQ has materialized a Bool, independent
                        // of either operand's actual type. Never replay it.
                        writeln!(out, "{done}:").unwrap();
                        let dest = slot(out, &done, dst, xtensa);
                        writeln!(out, "  %eq_bool_ptr_{pc} = getelementptr i8, ptr {dest}, i32 1
  %eq_raw_{pc} = load i8, ptr %eq_bool_ptr_{pc}, align 1
  %eq_done_{pc} = trunc i8 %eq_raw_{pc} to i1
  store i1 %eq_done_{pc}, ptr %r{dst}
  store i1 false, ptr %dirty_{dst}
  br label %{next}").unwrap();
                    } else {
                        fast_status(out, &status, &status, next);
                    }
                    writeln!(out, "eq_fast_{pc}:").unwrap();
                }
                let first = sref(out, &x, &a, xtensa);
                let second = sref(out, &y, &b, xtensa);
                writeln!(out, "  %str_equal_{pc} = call i32 @uvm_str_eq(ptr {first}, ptr {second})").unwrap();
                if kind == Kind::Bool {
                    writeln!(out, "  %str_bool_{pc} = icmp ne i32 %str_equal_{pc}, 0
  store i1 %str_bool_{pc}, ptr %r{dst}").unwrap();
                } else {
                    // A mixed destination can own another value, even one
                    // of the strings just compared. Replace it only now.
                    debug_assert!(!kind.native());
                    let status = format!("eq_result_{pc}");
                    writeln!(out, "  %{status} = call i32 @uvm_aot_set_bool(ptr %ctx, i32 {dst}, i32 %str_equal_{pc})").unwrap();
                    fast_status(out, &status, &status, next);
                    return;
                }
            }
            Self::Length { input, poll, machine } => {
                if poll && gc_hint == 0 {
                    out.push_str("  call void @uvm_aot_collect_if_due(ptr %ctx)\n");
                }
                let label = format!("strlen_{pc}");
                let register = slot(out, &label, input, xtensa);
                let payload = sref(out, &label, &register, xtensa);
                // v10 inline values store UTF-16 units in the high nibble
                // of byte zero. An inline word is never a record address.
                writeln!(out, "  %str_first_{pc} = load i8, ptr {payload}, align 1
  %str_tag_{pc} = and i8 %str_first_{pc}, 1
  %str_short_{pc} = icmp ne i8 %str_tag_{pc}, 0
  br i1 %str_short_{pc}, label %str_inline_{pc}, label %str_record_{pc}
str_inline_{pc}:
  %str_nibble_{pc} = lshr i8 %str_first_{pc}, 4
  %str_small_{pc} = zext i8 %str_nibble_{pc} to i32
  br label %str_count_{pc}
str_record_{pc}:
  %str_header_{pc} = load ptr, ptr {payload}, align 4
  %str_units_ptr_{pc} = getelementptr %uvm_str, ptr %str_header_{pc}, i32 0, i32 2
  %str_long_{pc} = load i32, ptr %str_units_ptr_{pc}, align 4
  br label %str_count_{pc}
str_count_{pc}:
  %str_units_{pc} = phi i32 [ %str_small_{pc}, %str_inline_{pc} ], [ %str_long_{pc}, %str_record_{pc} ]").unwrap();
                if kind == Kind::Primitive(6) || kind == Kind::UInt32 {
                    writeln!(out, "  store i32 %str_units_{pc}, ptr %r{dst}").unwrap();
                } else if machine {
                    // A mixed destination can still own a managed value.
                    // Preserve the i32 tag even when no local slot is safe.
                    debug_assert!(!kind.native());
                    let status = format!("str_result_{pc}");
                    writeln!(out, "  %str_bits_{pc} = zext i32 %str_units_{pc} to i64
  %{status} = call i32 @uvm_aot_set_primitive(ptr %ctx, i32 {dst}, i32 6, i64 %str_bits_{pc})").unwrap();
                    fast_status(out, &status, &status, next);
                    return;
                } else {
                    writeln!(out, "  %str_len_{pc} = uitofp i32 %str_units_{pc} to double").unwrap();
                    if kind != Kind::Number {
                        debug_assert!(!kind.native());
                        let status = format!("str_result_{pc}");
                        writeln!(out, "  %{status} = call i32 @uvm_aot_set_number(ptr %ctx, i32 {dst}, double %str_len_{pc})").unwrap();
                        fast_status(out, &status, &status, next);
                        return;
                    }
                    writeln!(out, "  store double %str_len_{pc}, ptr %r{dst}").unwrap();
                }
            }
        }
        writeln!(out, "  store i1 true, ptr %dirty_{dst}\n  br label %{next}").unwrap();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use super::super::tests::guard_program;
    use crate::ir::Program;
    use uvm_runtime::kernel::layout::{abi10, BIGINT};

    fn fixture(ops: Vec<Operation>, tags: &[Option<u8>], arity: usize) -> Program {
        let mut p = guard_program(ops, tags.len(), arity);
        p.abi_version = uvm_runtime::aot::TYPED_ABI_VERSION;
        p.functions[0].verified_tags = tags.to_vec();
        p
    }

    fn linked(p: &Program, width: u32, features: u32, fast_only: bool) -> String {
        let target = if width == 4 { "xtensa-esp-elf" } else { "x86_64-pc-windows-msvc" };
        let llvm = crate::emit_linked_llvm(p, target, true, fast_only, false, abi10(width, features)).unwrap().0;
        let name = if fast_only { "@uvm_aot_fn_0(ptr %ctx)" } else { "@uvm_aot_fn_0_fast(ptr %ctx)" };
        llvm.rsplit_once(&format!("i32 {name} {{")).unwrap().1.split("\n}").next().unwrap().to_owned()
    }

    #[test]
    fn direct_reads_require_checked_layout_and_keep_utf16_lengths_and_boolean_native() {
        use Operation::*;
        let p = fixture(vec![
            Value { opcode: 0, a: 1, b: 3, c: 0 },
            Value { opcode: 9, a: 2, b: 0, c: 1 },
            Branch { register: 2, when_false: 5 },
            Value { opcode: 55, a: 3, b: 64, c: 1 << 16 },
            Return { register: 3 },
            Value { opcode: 84, a: 4, b: 0, c: 0 },
            Return { register: 4 },
        ], &[Some(3), Some(3), Some(2), Some(1), Some(1)], 1);
        for (width, features) in [(4, 0), (4, BIGINT), (8, BIGINT)] {
            for fast_only in [false, true] {
                let ir = linked(&p, width, features, fast_only);
                assert_eq!(ir.matches("call i32 @uvm_str_eq(").count(), 1);
                assert_eq!(ir.matches("call void @uvm_aot_collect_if_due(").count(), 1);
                assert!(ir.find("@uvm_aot_collect_if_due(") < ir.find("%strlen_3_slots = load ptr"));
                assert!(ir.contains(&format!("getelementptr i8, ptr %eq_l_1_slot, i32 {width}")));
                assert_eq!(ir.matches("lshr i8 %str_first_").count(), 2);
                assert_eq!(ir.matches("getelementptr %uvm_str, ptr %str_header_").count(), 2);
                assert!(ir.contains("store i1 %str_bool_1, ptr %r2"));
                assert!(ir.contains("store double %str_len_3, ptr %r3"));
                assert!(ir.contains("store double %str_len_5, ptr %r4"));
                assert_eq!(ir.matches("call i32 @uvm_aot_return_scalar_counted(ptr %ctx, i32 11, i64 %result_").count(), 2);
                for helper in ["condition", "value_op", "seq_op", "eq", "set_bool", "set_number", "return_counted"] {
                    assert!(!ir.contains(&format!("call i32 @uvm_aot_{helper}(")), "{ir}");
                }
            }
        }
        let raw = crate::emit_fixed_llvm(&p, "xtensa-esp-elf").unwrap();
        assert!(raw.contains("call i32 @uvm_aot_eq("));
        assert!(!raw.contains("@uvm_str_eq("));
        assert!(!raw.contains("%uvm_invocation"));
    }

    #[test]
    fn machine_string_lengths_stay_i32_in_native_and_mixed_destinations() {
        use Operation::*;
        let mut p = fixture(vec![
            Value { opcode: 55, a: 1, b: 64, c: 1 << 16 },
            Value { opcode: 84, a: 2, b: 0, c: 0 },
            Value { opcode: 60, a: 3, b: 1, c: 6 | 13 << 8 | 2 << 16 },
            Value { opcode: 3, a: 4, b: 0, c: 0 },
            Value { opcode: 84, a: 4, b: 0, c: 0 },
            Return { register: 3 },
        ], &[Some(3), Some(11), Some(11), Some(2), None], 1);
        p.functions[0].bindings.machine_numbers = true;
        for (width, features) in [(4, 0), (8, BIGINT)] {
            for fast_only in [false, true] {
                let ir = linked(&p, width, features, fast_only);
                assert!(ir.contains("store i32 %str_units_0, ptr %r1"));
                assert!(ir.contains("store i32 %str_units_1, ptr %r2"));
                assert!(ir.contains("icmp slt i32"));
                assert!(ir.contains("call i32 @uvm_aot_set_primitive(ptr %ctx, i32 4, i32 6, i64 %str_bits_4)"));
                assert!(!ir.contains("uitofp i32 %str_units_"));
                assert!(!ir.contains("call i32 @uvm_aot_primitive_op("));
            }
        }
    }

    #[test]
    fn mixed_eq_checks_tag_before_payload_and_reloads_success_without_replay() {
        use Operation::*;
        for (b, c, operand) in [(0, 1, "r"), (1, 0, "l")] {
            let p = fixture(vec![
                Value { opcode: 9, a: 2, b, c },
                Value { opcode: 12, a: 3, b: 2, c: 0 },
                Return { register: 3 },
            ], &[Some(3), None, Some(2), Some(2)], 2);
            let ir = linked(&p, 4, 0, true);
            let tag = format!("load i8, ptr %eq_{operand}_0_slot");
            assert!(ir.find(&tag).unwrap() < ir.find("br i1 %eq_string_0").unwrap());
            assert!(ir.find("eq_fast_0:").unwrap() < ir.find("%eq_l_0_sref =").unwrap());
            assert!(ir.find("@uvm_aot_eq(").unwrap() < ir.find("%eq_reload_0_slots = load ptr").unwrap());
            assert_eq!(ir.matches("call i32 @uvm_aot_eq(").count(), 1);
            assert_eq!(ir.matches("call i32 @uvm_str_eq(").count(), 1);
            assert_eq!(ir.matches("store i32 0, ptr %position_pc").count(), 1);
            assert!(!ir.contains("guard_fallback"));
            assert!(ir.contains("store i1 %eq_done_0, ptr %r2"));
        }
    }

    #[test]
    fn two_unproven_operands_compare_directly_only_when_both_are_strings() {
        use Operation::*;
        let build = |tags: &[Option<u8>], machine: bool| {
            let mut p = fixture(vec![
                Value { opcode: 9, a: 2, b: 0, c: 1 },
                Branch { register: 2, when_false: 3 },
                Return { register: 0 },
                Return { register: 1 },
            ], tags, 2);
            p.functions[0].bindings.machine_numbers = machine;
            p
        };
        for (width, features) in [(4, 0), (8, BIGINT)] {
            for fast_only in [false, true] {
                let ir = linked(&build(&[None, None, Some(2)], true), width, features, fast_only);
                // Neither payload is addressed before both tags have matched.
                let first = ir.find("load i8, ptr %eq_l_0_slot").unwrap();
                let second = ir.find("load i8, ptr %eq_r_0_slot").unwrap();
                assert!(first < second && second < ir.find("%eq_l_0_sref =").unwrap());
                assert_eq!(ir.matches("label %eq_other_0").count(), 2);
                assert_eq!(ir.matches("call i32 @uvm_aot_eq(").count(), 1);
                assert_eq!(ir.matches("call i32 @uvm_str_eq(").count(), 1);
                assert!(ir.contains("store i1 %eq_done_0, ptr %r2"));
                assert!(!ir.contains("@uvm_aot_condition("));
            }
        }
        for (tags, machine) in [
            ([None, None, None], true),         // shared destination
            ([None, None, Some(2)], false),     // older numeric model
            ([None, Some(4), Some(2)], true),   // comparison with null
            ([Some(0), None, Some(2)], true),   // no such representation
        ] {
            let ir = linked(&build(&tags, machine), 4, 0, true);
            assert!(!ir.contains("@uvm_str_eq("), "{tags:?}");
            assert!(ir.contains("call i32 @uvm_aot_eq("), "{tags:?}");
        }
    }

    #[test]
    fn dynamic_sequence_retains_array_path_and_mixed_destination_releases_old_owner() {
        use Operation::*;
        let p = fixture(vec![
            Value { opcode: 84, a: 2, b: 1, c: 0 },
            Value { opcode: 9, a: 1, b: 0, c: 1 },
            Return { register: 1 },
        ], &[Some(3), None, Some(1)], 2);
        let ir = linked(&p, 8, BIGINT, true);
        assert!(ir.contains("call i32 @uvm_aot_seq_op("));
        assert!(!ir.contains("%str_header_"));
        assert!(ir.find("call i32 @uvm_str_eq(").unwrap() < ir.find("call i32 @uvm_aot_set_bool(").unwrap());
        assert!(!ir.contains("%eq_reload_1"));
    }
}
