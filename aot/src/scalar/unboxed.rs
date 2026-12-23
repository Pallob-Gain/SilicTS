//! SilicTS checked reads of an untyped frame slot. Project license not selected.
//!
//! An UNBOX compares the tag that the slot already holds. Fixed code does that
//! in place and calls the runtime only to report a value of another kind.
use super::{spills, store_bits, strings, Analysis, Function, Kind, NativeUses};
use crate::ir::Operation;
use std::fmt::Write;
use uvm_runtime::kernel::layout::Layout10;

/// Every operation that reads its registers from the frame.
pub(super) fn frame_uses(f: &Function, a: &Analysis) -> Option<NativeUses> {
    let managed: Vec<_> = f.blocks.iter().map(|block| !a.pure[block.pc]
        || matches!(block.operation, Operation::Call { .. } | Operation::Value { opcode: 70, .. })).collect();
    NativeUses::new(f, &managed)
}

/// `needed` when a reader takes the result from the frame. Its slot must then
/// be free of owners, or the general helper keeps the whole operation.
pub(super) fn direct(f: &Function, a: &Analysis, source: usize, destination: usize, needed: bool) -> bool {
    !a.kinds[source].native() && matches!(a.kinds[destination], Kind::Number | Kind::Bool | Kind::Primitive(_))
        && (!needed || spills::permanent(f, &a.kinds, destination))
}

/// Continues at `next` with the value, or at the call that follows here.
#[allow(clippy::too_many_arguments)]
pub(super) fn emit(
    out: &mut String, f: &Function, a: &Analysis, pc: usize, source: usize, destination: usize, needed: bool,
    layout: Layout10, next: &str,
) {
    let kind = a.kinds[destination];
    let (tag, offset) = match kind {
        Kind::Number => (layout.tag_number, layout.number_offset),
        Kind::Bool => (layout.tag_bool, layout.bool_offset),
        _ => (layout.tag_primitive, layout.primitive_bits),
    };
    let slot = strings::slot(out, &format!("unbox_{pc}"), source, layout.pointer_bytes == 4);
    writeln!(out, "  %unbox_tag_{pc} = load i8, ptr {slot}, align 4\n  %unbox_same_{pc} = icmp eq i8 %unbox_tag_{pc}, {tag}").unwrap();
    let mut same = format!("%unbox_same_{pc}");
    if let Kind::Primitive(primitive) = kind {
        writeln!(out, "  br i1 {same}, label %unbox_kind_{pc}, label %unbox_call_{pc}, !prof !3\nunbox_kind_{pc}:
  %unbox_kind_ptr_{pc} = getelementptr i8, ptr {slot}, i32 {}
  %unbox_primitive_{pc} = load i8, ptr %unbox_kind_ptr_{pc}, align 1
  %unbox_exact_{pc} = icmp eq i8 %unbox_primitive_{pc}, {primitive}", layout.primitive_kind).unwrap();
        same = format!("%unbox_exact_{pc}");
    }
    writeln!(out, "  br i1 {same}, label %unbox_read_{pc}, label %unbox_call_{pc}, !prof !3\nunbox_read_{pc}:
  %unbox_payload_{pc} = getelementptr i8, ptr {slot}, i32 {offset}").unwrap();
    if kind == Kind::Bool {
        writeln!(out, "  %unbox_byte_{pc} = load i8, ptr %unbox_payload_{pc}, align 1\n  %unbox_raw_{pc} = zext i8 %unbox_byte_{pc} to i64").unwrap();
    } else {
        writeln!(out, "  %unbox_raw_{pc} = load i64, ptr %unbox_payload_{pc}, align 4").unwrap();
    }
    store_bits(out, destination, kind, &format!("%unbox_raw_{pc}"), &format!("unbox_{pc}"));
    writeln!(out, "  store i1 {needed}, ptr %dirty_{destination}").unwrap();
    if needed {
        let written = spills::write_frame(out, f, &a.kinds, &[destination], format_args!("unbox_{pc}"), layout);
        debug_assert!(written);
    }
    writeln!(out, "  br label %{next}\nunbox_call_{pc}:").unwrap();
}

#[cfg(test)]
mod tests {
    use super::super::tests::guard_program;
    use super::*;
    use crate::ir::Program;
    use uvm_runtime::{aot::Constant, kernel::layout::{abi10, BIGINT}};
    use Operation::Value as V;

    const UNTYPED: Option<u8> = None;
    const NUMBER: Option<u8> = Some(1);
    const BOOL: Option<u8> = Some(2);
    const I32: Option<u8> = Some(11);
    const F32: Option<u8> = Some(14);

    /// The parameters 0 and 1 hold untyped captured variables.
    fn program(mut operations: Vec<Operation>, tags: &[Option<u8>]) -> Program {
        operations.insert(0, V { opcode: 38, a: 2, b: 0, c: 0 });
        let mut p = guard_program(operations, tags.len(), 2);
        p.abi_version = uvm_runtime::aot::TYPED_ABI_VERSION;
        p.constants.push(Constant::Primitive { kind: 6, bits: 7 });
        let f = &mut p.functions[0];
        f.bindings.machine_numbers = true;
        f.verified_tags = tags.to_vec();
        f.bindings.cell_tags = vec![None; tags.len()];
        p
    }

    fn emitted(p: &Program, width: u32) -> String {
        let target = if width == 4 { "xtensa-esp-elf" } else { "x86_64-pc-windows-msvc" };
        let layout = abi10(width, if width == 8 { BIGINT } else { 0 });
        let llvm = crate::emit_linked_llvm(p, target, true, true, false, layout).unwrap().0;
        llvm.rsplit_once("i32 @uvm_aot_fn_0(ptr %ctx) {").unwrap().1.split("\n}").next().unwrap().to_owned()
    }

    /// Check the untyped register 2, then add the result to itself.
    fn checked(tag: Option<u8>, kind: usize) -> Program {
        program(vec![V { opcode: 70, a: 3, b: 2, c: kind }, V { opcode: 60, a: 4, b: 3, c: 3 << 16 | 1 << 8 | (kind - 5) },
            Operation::Return { register: 4 }], &[UNTYPED, UNTYPED, UNTYPED, tag, tag])
    }

    #[test]
    fn a_checked_read_compares_the_tag_in_place() {
        for (tag, kind, ty) in [(I32, 11, "i32"), (F32, 14, "float")] {
            for width in [4, 8] {
                let ir = emitted(&checked(tag, kind), width);
                assert!(ir.contains("%unbox_same_1 = icmp eq i8 %unbox_tag_1, 6\n"), "{ir}");
                assert!(ir.contains(&format!("%unbox_exact_1 = icmp eq i8 %unbox_primitive_1, {}\n", kind - 5)), "{ir}");
                assert!(ir.contains(&format!("store {ty} %unbox_1_")), "{ir}");
                // Only the addition reads the value, so its slot stays unwritten.
                assert!(!ir.contains("spill_unbox_1"), "{ir}");
                // The one call follows a mismatch.
                assert!(ir.find("unbox_call_1:").unwrap() < ir.find("@uvm_aot_unbox_scalar(").unwrap(), "{ir}");
                assert_eq!(ir.matches("@uvm_aot_unbox_scalar(").count(), 1);
            }
        }
    }

    #[test]
    fn a_frame_reader_still_finds_the_checked_value() {
        let uses = [(I32, 11, V { opcode: 60, a: 4, b: 3, c: 3 << 16 | 1 << 8 | 6 }), (NUMBER, 1, V { opcode: 4, a: 4, b: 3, c: 3 }),
            (BOOL, 2, Operation::Branch { register: 3, when_false: 4 })];
        for (tag, kind, native) in uses {
            // The variable takes the value from its slot, the last operation from the local.
            let p = program(vec![V { opcode: 70, a: 3, b: 2, c: kind }, V { opcode: 39, a: 1, b: 3, c: 0 }, native,
                Operation::Return { register: 3 }], &[UNTYPED, UNTYPED, UNTYPED, tag, tag]);
            let ir = emitted(&p, 4);
            let read = ir.split_once("unbox_read_1:").expect(&ir).1.split_once("unbox_call_1:").unwrap().0;
            assert!(read.contains("%spill_unbox_1_3_payload"), "{read}");
        }
    }

    #[test]
    fn a_slot_that_can_own_keeps_the_general_check() {
        // Register 3 also receives an untyped value.
        let p = program(vec![V { opcode: 70, a: 3, b: 2, c: 11 }, V { opcode: 39, a: 1, b: 3, c: 0 },
            V { opcode: 38, a: 3, b: 0, c: 0 }, Operation::Return { register: 3 }], &[UNTYPED; 4]);
        assert!(!emitted(&p, 4).contains("unbox_read_1:"));
    }
}
