// SilicTS typed string addition. Project license not selected.
use super::{fast_status, strings::slot, Function, Operation};
use std::fmt::Write;

// The surrounding managed boundary has already published numeric operands,
// the current PC and the instruction charge. Read only verifier-proven inputs.
pub(super) fn emit(
    out: &mut String, function: &Function, pc: usize, xtensa: bool, next: &str,
) -> bool {
    let Operation::Value { opcode: 4, a, b, c } = function.blocks[pc].operation else {
        return false;
    };
    let tag = |r: usize| function.verified_tags.get(r).copied().flatten();
    let inputs = match (tag(b), tag(c)) {
        (Some(3), Some(3)) => 0,
        (Some(1), Some(3)) => 1,
        (Some(3), Some(1)) => 2,
        _ => return false,
    };
    // Only a permanent string register can treat any other tag as empty.
    // A dynamic slot must first guard its actual previous owner.
    let mode = match tag(a) {
        Some(3) => inputs,
        None => inputs | 4,
        _ => return false,
    };
    let dst = slot(out, &format!("join_d_{pc}"), a, xtensa);
    let x = slot(out, &format!("join_a_{pc}"), b, xtensa);
    let y = slot(out, &format!("join_b_{pc}"), c, xtensa);
    writeln!(out, "  %join_charge_{pc} = getelementptr %uvm_invocation, ptr %position, i32 0, i32 5
  %joined_{pc} = call i32 @uvm_str_add(ptr %ctx, ptr %join_charge_{pc}, ptr {dst}, ptr {x}, ptr {y}, i32 {mode})
  %join_handled_{pc} = icmp ne i32 %joined_{pc}, -1
  br i1 %join_handled_{pc}, label %join_checked_{pc}, label %join_general_{pc}, !prof !3
join_general_{pc}:
  %join_fallback_{pc} = call i32 @uvm_aot_add(ptr %ctx, i32 {a}, i32 {b}, i32 {c})").unwrap();
    let fallback = format!("join_fallback_{pc}");
    fast_status(out, &fallback, &fallback, next);
    writeln!(out, "join_checked_{pc}:").unwrap();
    let joined = format!("joined_{pc}");
    fast_status(out, &joined, &joined, next);
    true
}

#[cfg(test)]
mod tests {
    use super::super::tests::guard_program;
    use super::Operation::*;
    use uvm_runtime::kernel::layout::{abi10, BIGINT};

    #[test]
    fn only_concrete_string_pairs_or_number_text_pairs_use_native_add() {
        for (tags, mode) in [
            ([Some(3), Some(3), Some(3)], Some(0)),
            ([Some(3), Some(1), None], Some(6)),
            ([Some(1), Some(3), None], Some(5)),
            ([Some(3), None, None], None),
        ] {
            let mut p = guard_program(vec![
                Value { opcode: 4, a: 2, b: 0, c: 1 }, Return { register: 2 },
            ], 3, 2);
            p.abi_version = uvm_runtime::aot::TYPED_ABI_VERSION;
            p.functions[0].verified_tags = tags.to_vec();
            let target = "x86_64-pc-windows-msvc";
            let mut invalid = abi10(8, BIGINT);
            invalid.stride += 8;
            assert!(crate::emit_linked_llvm(&p, target, true, true, false, invalid).is_err());
            let ir = crate::emit_linked_llvm(&p, target, true, true, false, abi10(8, BIGINT)).unwrap().0;
            let call = ir.lines().find(|l| l.contains("call i32 @uvm_str_add("));
            assert_eq!(call.is_some(), mode.is_some());
            if let Some(mode) = mode {
                assert!(call.unwrap().ends_with(&format!("i32 {mode})")));
                assert!(ir.contains("icmp ne i32 %joined_0, -1"));
            }
            assert!(!crate::emit_llvm(&p, target).unwrap().contains("@uvm_str_add("));
        }
    }
}
