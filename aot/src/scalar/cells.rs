// SilicTS direct access to captured variables. Project license not selected.
//! The verified writes of a closed captured variable all have one type, so a
//! scalar variable is a payload with a constant tag and nothing to release.
//! The handle in a register slot points at the variable and the register owns
//! it, so an access needs no frame, no position and no failure edge. Every
//! access uses memory. A call, a suspension or another closure therefore sees
//! the exact value, and native code sees theirs.
use super::{rep_kind, strings, verified_kind, Function, Kind, Operation};
use crate::values::writes;
use std::fmt::Write;
use uvm_runtime::kernel::layout::Layout10;

/// The kind of the variable whose cell this register holds.
pub(super) fn closed(function: &Function, cell: usize) -> Option<Kind> {
    let kind = rep_kind(usize::from((*function.bindings.cell_tags.get(cell)?)?));
    matches!(kind, Kind::Number | Kind::Bool | Kind::Primitive(1..=9)).then_some(kind)
}

/// The operand of a CELL without a value. A direct write stores a payload
/// alone, so a scalar variable gets its tag when it is created. The general
/// helper performs the first write of any other variable.
pub(crate) fn empty(tags: &[Option<u8>], cell: usize) -> usize {
    match tags.get(cell) {
        Some(&Some(tag @ (1 | 2 | 6..=14))) => tag.into(),
        _ => 0,
    }
}

/// Is the variable whose cell this register holds always a string?
pub(super) fn string(function: &Function, cell: usize) -> bool {
    function.bindings.cell_tags.get(cell) == Some(&Some(3))
}

/// What CELL_GET leaves in its verified destination.
pub(super) fn result(function: &Function, destination: usize, cell: usize) -> Option<Kind> {
    closed(function, cell).filter(|&kind| verified_kind(function, destination) == Some(kind))
}

/// Can this access run on native locals alone?
pub(super) fn direct(function: &Function, operation: Operation, kinds: &[Kind]) -> bool {
    match operation {
        Operation::Value { opcode: 38, a, b, .. } => result(function, a, b) == Some(kinds[a]),
        Operation::Value { opcode: 39, a, b, .. } => closed(function, a)
            .is_some_and(|kind| kinds[b] == kind || kinds[b] == Kind::UInt32 && kind == Kind::Number),
        _ => false,
    }
}

/// Is any access of this function worth another analysis?
pub(super) fn present(function: &Function) -> bool {
    function.blocks.iter().any(|block| match block.operation {
        Operation::Value { opcode: 38, b: cell, .. } | Operation::Value { opcode: 39, a: cell, .. } => closed(function, cell).is_some(),
        _ => false,
    })
}

pub(super) fn cell(operation: Operation) -> Option<usize> {
    match operation {
        Operation::Value { opcode: 38, b: cell, .. } | Operation::Value { opcode: 39, a: cell, .. } => Some(cell),
        _ => None,
    }
}

/// Load the handle of one register.
pub(super) fn handle(out: &mut String, name: &str, register: usize, layout: Layout10) -> String {
    let slot = strings::slot(out, name, register, layout.pointer_bytes == 4);
    writeln!(out, "  %{name}_ref = getelementptr i8, ptr {slot}, i32 {}
  %{name} = load ptr, ptr %{name}_ref, align {}", layout.cell_offset, layout.pointer_bytes).unwrap();
    format!("%{name}")
}

/// Captures that a loop accesses. No instruction replaces them, so one load
/// at the entry serves the whole invocation. A resumed body enters again.
pub(super) struct Handles(Vec<usize>);

impl Handles {
    pub(super) fn plan(function: &Function, pure: &[bool]) -> Self {
        let mut loops = vec![false; function.blocks.len()];
        for block in &function.blocks {
            let target = match block.operation {
                Operation::Jump { target } | Operation::Branch { when_false: target, .. } => target,
                _ => continue,
            };
            if target <= block.pc { loops[target..=block.pc].fill(true); }
        }
        let mut found: Vec<_> = function.blocks.iter()
            .filter(|block| loops[block.pc] && pure[block.pc])
            .filter_map(|block| cell(block.operation)).filter(|&cell| cell < function.arity).collect();
        found.sort_unstable();
        found.dedup();
        for block in &function.blocks {
            for written in writes(block.operation).into_iter().flatten().chain(block.catch.map(|c| c.register)) {
                found.retain(|&cell| cell != written);
            }
        }
        Self(found)
    }

    pub(super) fn entry(&self, out: &mut String, layout: Layout10) {
        for &register in &self.0 { handle(out, &format!("captured_{register}"), register, layout); }
    }

    /// Emit an access that `direct` accepted.
    pub(super) fn emit(&self, out: &mut String, function: &Function, operation: Operation, kinds: &[Kind], pc: usize, layout: Layout10) -> bool {
        let Some(register) = cell(operation) else { return false };
        writeln!(out, "  ; silicts-pc {pc}").unwrap();
        let base = if self.0.contains(&register) { format!("%captured_{register}") } else {
            handle(out, &format!("captured_at_{pc}"), register, layout)
        };
        access(out, function, operation, kinds, pc, &base, layout);
        true
    }
}

/// Read or write the variable behind the handle `base`.
pub(super) fn access(out: &mut String, function: &Function, operation: Operation, kinds: &[Kind], pc: usize, base: &str, layout: Layout10) {
    let kind = cell(operation).and_then(|register| closed(function, register)).expect("direct captured variable");
    // The low bytes of a primitive hold its value at every width. The
    // bytes above are zero for its kind and stay so.
    let (offset, ty, align) = match kind {
        Kind::Number => (layout.number_offset, "double", 4),
        Kind::Bool => (layout.bool_offset, "i8", 1),
        _ => (layout.primitive_bits, kind.llvm(), 4),
    };
    writeln!(out, "  %variable_{pc} = getelementptr i8, ptr {base}, i32 {}", layout.cell_value + offset).unwrap();
    match operation {
        Operation::Value { opcode: 38, a, .. } => {
            writeln!(out, "  %held_{pc} = load {ty}, ptr %variable_{pc}, align {align}, !noalias !2").unwrap();
            let value = if kind == Kind::Bool {
                writeln!(out, "  %flag_{pc} = trunc i8 %held_{pc} to i1").unwrap();
                format!("%flag_{pc}")
            } else {
                format!("%held_{pc}")
            };
            writeln!(out, "  store {} {value}, ptr %r{a}\n  store i1 true, ptr %dirty_{a}", kind.llvm()).unwrap();
        }
        Operation::Value { opcode: 39, b, .. } => {
            writeln!(out, "  %given_{pc} = load {}, ptr %r{b}", kinds[b].llvm()).unwrap();
            let value = if kind == Kind::Bool {
                writeln!(out, "  %byte_{pc} = zext i1 %given_{pc} to i8").unwrap();
                format!("%byte_{pc}")
            } else if kinds[b] == Kind::UInt32 {
                writeln!(out, "  %number_{pc} = uitofp i32 %given_{pc} to double").unwrap();
                format!("%number_{pc}")
            } else {
                format!("%given_{pc}")
            };
            writeln!(out, "  store {ty} {value}, ptr %variable_{pc}, align {align}, !noalias !2").unwrap();
        }
        _ => unreachable!(),
    }
}

#[cfg(test)]
mod tests {
    use super::super::tests::guard_program;
    use super::*;
    use crate::ir::{CatchTarget, Program};
    use uvm_runtime::{aot::Constant, kernel::layout::{abi10, BIGINT}};
    use Operation::Value as V;

    const NUMBER: Option<u8> = Some(1);
    const BOOL: Option<u8> = Some(2);
    const TEXT: Option<u8> = Some(3);
    const I32: Option<u8> = Some(11);
    const I64: Option<u8> = Some(13);
    const F32: Option<u8> = Some(14);

    fn program(operations: Vec<Operation>, tags: &[Option<u8>], cells: &[Option<u8>], arity: usize) -> Program {
        let mut p = guard_program(operations, tags.len(), arity);
        p.abi_version = uvm_runtime::aot::TYPED_ABI_VERSION;
        p.constants.push(Constant::Primitive { kind: 6, bits: 7 });
        let f = &mut p.functions[0];
        f.bindings.machine_numbers = true;
        f.verified_tags = tags.to_vec();
        f.bindings.cell_tags = cells.to_vec();
        p
    }

    fn emitted(p: &Program, width: u32) -> String {
        let target = if width == 4 { "xtensa-esp-elf" } else { "x86_64-pc-windows-msvc" };
        let layout = abi10(width, if width == 8 { BIGINT } else { 0 });
        let llvm = crate::emit_linked_llvm(p, target, true, true, false, layout).unwrap().0;
        llvm.rsplit_once("i32 @uvm_aot_fn_0(ptr %ctx) {").unwrap().1.split("\n}").next().unwrap().to_owned()
    }

    /// Copy the captured variable 0 to the captured variable 1.
    fn copy() -> Vec<Operation> {
        vec![V { opcode: 38, a: 2, b: 0, c: 0 }, V { opcode: 39, a: 1, b: 2, c: 0 }, V { opcode: 0, a: 3, b: 1, c: 0 },
            Operation::Return { register: 3 }]
    }

    #[test]
    fn a_closed_scalar_is_read_and_written_in_place() {
        for (tag, ty, offset) in [(I32, "i32", 4), (I64, "i64", 4), (F32, "float", 4), (NUMBER, "double", 8), (BOOL, "i8", 1)] {
            let p = program(copy(), &[None, None, tag, Some(5)], &[tag, tag, None, None], 2);
            for (width, pointer) in [(4, 4), (8, 8)] {
                let ir = emitted(&p, width);
                assert!(ir.contains(&format!("%captured_at_0_ref = getelementptr i8, ptr %captured_at_0_slot, i32 {pointer}\n  %captured_at_0 = load ptr")), "{ir}");
                if width == 4 {
                    assert!(ir.contains(&format!("%variable_0 = getelementptr i8, ptr %captured_at_0, i32 {offset}\n  %held_0 = load {ty}, ptr %variable_0")));
                    assert!(ir.contains(&format!("%variable_1 = getelementptr i8, ptr %captured_at_1, i32 {offset}\n")));
                }
                assert!(ir.contains(&format!("store {ty} %")) && !ir.contains("@uvm_aot_cell_"));
                assert!(!ir.contains("call i32 @uvm_aot_set_"));
            }
        }
    }

    #[test]
    fn only_a_closed_scalar_gets_its_tag_when_it_is_created() {
        let tags = [NUMBER, BOOL, TEXT, I32, F32, None];
        assert_eq!((0..7).map(|cell| empty(&tags, cell)).collect::<Vec<_>>(), [1, 2, 0, 11, 14, 0, 0]);
        let create = |c| program(vec![V { opcode: 37, a: 0, b: 65535, c }, V { opcode: 0, a: 3, b: 1, c: 0 },
            Operation::Return { register: 3 }], &[None, None, None, Some(5)], &[I32, None, None, None], 0);
        assert!(emitted(&create(11), 4).contains("@uvm_aot_cell(ptr %ctx, i32 0, i32 65535, i32 11)"));
        assert!(create(0).validate().is_ok() && create(11).validate().is_ok());
        assert_eq!(create(14).validate().unwrap_err(), "invalid AOT reserved operand");
    }

    #[test]
    fn an_open_variable_or_an_unproven_value_keeps_the_helpers() {
        for (tags, cells) in [
            ([None, None, I32, Some(5)], vec![None, None, None, None]),
            ([None, None, None, Some(5)], vec![I32, I32, None, None]),
            ([None, None, I32, Some(5)], Vec::new()),
        ] {
            let ir = emitted(&program(copy(), &tags, &cells, 2), 4);
            assert!(ir.contains("@uvm_aot_cell_get(") && !ir.contains("%variable_0"), "{ir}");
        }
        // Another type of the target also needs the checked write.
        let ir = emitted(&program(copy(), &[None, None, I32, Some(5)], &[I32, F32, None, None], 2), 4);
        assert!(ir.contains("%variable_0") && ir.contains("@uvm_aot_cell_set(") && !ir.contains("%variable_1"));
    }

    #[test]
    fn a_loop_loads_the_handle_of_a_stable_capture_once() {
        let step = vec![Operation::Poll, V { opcode: 38, a: 2, b: 0, c: 0 }, V { opcode: 39, a: 0, b: 2, c: 0 },
            Operation::Branch { register: 1, when_false: 0 }, V { opcode: 0, a: 3, b: 1, c: 0 }, Operation::Return { register: 3 }];
        let tags = [None, BOOL, I32, Some(5)];
        let mut p = program(step, &tags, &[I32, None, None, None], 2);
        let ir = emitted(&p, 4);
        assert_eq!(ir.matches("%captured_0 = load ptr").count(), 1);
        assert!(ir.find("%captured_0 = load ptr") < ir.find("pc_0:") && !ir.contains("%captured_at_"));
        // A caught error replaces the register, so each access loads it.
        p.functions[0].blocks[1].catch = Some(CatchTarget { block: 4, register: 0 });
        let ir = emitted(&p, 4);
        assert!(!ir.contains("%captured_0 = load ptr") && ir.contains("%captured_at_"));
    }

    #[test]
    fn a_string_variable_changes_owner_without_the_general_helper() {
        let p = program(copy(), &[None, None, TEXT, Some(5)], &[TEXT, TEXT, None, None], 2);
        let ir = emitted(&p, 4);
        assert!(ir.contains("%str_store_0_src = load ptr, ptr %str_store_0_src_ref"));
        assert!(ir.contains("call i32 @uvm_str_store(") && !ir.contains("@uvm_aot_cell_get("));
        // A longer text continues with the helper, which owns the accounting.
        let assign = ir.find("%str_assign_1_done = call i32 @uvm_str_assign(ptr %str_assign_1, ptr %str_assign_1_src_sref)").unwrap();
        assert!(assign < ir.find("str_assign_1_longer:").unwrap());
        assert!(ir.find("str_assign_1_longer:") < ir.find("call i32 @uvm_aot_cell_set("));
        let ir = emitted(&program(copy(), &[None, None, None, Some(5)], &[TEXT, TEXT, None, None], 2), 4);
        assert!(!ir.contains("@uvm_str_assign(") && ir.contains("@uvm_aot_cell_set("));
    }
}
